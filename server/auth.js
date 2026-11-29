const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const { rateLimit } = require("express-rate-limit");

const ISSUER = "assistly-ai";
const AUDIENCE = "assistly-ai-app";
const COOKIE_NAME = "assistly_session";
const SESSION_DURATION = 8 * 60 * 60 * 1000;

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") {
    return false;
  }

  const first = Buffer.from(a);
  const second = Buffer.from(b);

  return (
    first.length === second.length &&
    crypto.timingSafeEqual(first, second)
  );
}

function safeUser(user) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
  };
}

function createAuthModule(prisma) {
  const router = express.Router();

  const limiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: "draft-8",
    legacyHeaders: false,
  });

  function cookieOptions() {
    return {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
    };
  }

  async function createSession(res, user) {
    const token = jwt.sign(
      { sub: user.id },
      process.env.AUTH_SECRET,
      {
        expiresIn: "8h",
        issuer: ISSUER,
        audience: AUDIENCE,
      }
    );

    const tokenHash = crypto
      .createHash("sha256")
      .update(token)
      .digest("hex");

    await prisma.authSession.create({
      data: {
        tokenHash,
        userId: user.id,
        expiresAt: new Date(Date.now() + SESSION_DURATION),
      },
    });

    res.cookie(COOKIE_NAME, token, {
      ...cookieOptions(),
      maxAge: SESSION_DURATION,
    });
  }

  async function requireAuth(req, res, next) {
    try {
      const token = req.cookies?.[COOKIE_NAME];

      if (!token || !process.env.AUTH_SECRET) {
        return res.status(401).json({
          error: "Authentication required.",
        });
      }

      const payload = jwt.verify(
        token,
        process.env.AUTH_SECRET,
        {
          issuer: ISSUER,
          audience: AUDIENCE,
        }
      );

      if (!payload || typeof payload.sub !== "string") {
        return res.status(401).json({
          error: "Invalid session.",
        });
      }

      const tokenHash = crypto
        .createHash("sha256")
        .update(token)
        .digest("hex");

      const session = await prisma.authSession.findUnique({
        where: { tokenHash },
        include: {
          user: {
            select: {
              id: true,
              email: true,
              name: true,
              role: true,
            },
          },
        },
      });

      if (
        !session ||
        session.userId !== payload.sub ||
        session.expiresAt <= new Date()
      ) {
        return res.status(401).json({
          error: "Session is invalid, expired, or revoked.",
        });
      }

      req.user = session.user;
      next();
    } catch {
      return res.status(401).json({
        error: "Invalid or expired session.",
      });
    }
  }

  router.post("/setup-owner", limiter, async (req, res) => {
    try {
      if (process.env.NODE_ENV !== "development") {
        return res.status(404).json({
          error: "Not found.",
        });
      }

      const expectedSecret = process.env.OWNER_SETUP_SECRET;
      const suppliedSecret = req.get("x-owner-setup-secret");

      if (
        !expectedSecret ||
        !safeEqual(suppliedSecret, expectedSecret)
      ) {
        return res.status(403).json({
          error: "Owner setup authorization failed.",
        });
      }

      if (!process.env.AUTH_SECRET) {
        return res.status(503).json({
          error: "Authentication is not configured.",
        });
      }

      const email =
        typeof req.body?.email === "string"
          ? req.body.email.trim().toLowerCase()
          : "";

      const password =
        typeof req.body?.password === "string"
          ? req.body.password
          : "";

      const name =
        typeof req.body?.name === "string"
          ? req.body.name.trim()
          : null;

      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({
          error: "A valid email address is required.",
        });
      }

      if (
        password.length < 12 ||
        Buffer.byteLength(password, "utf8") > 72
      ) {
        return res.status(400).json({
          error: "Password must be at least 12 characters and no more than 72 bytes.",
        });
      }

      if (name && name.length > 100) {
        return res.status(400).json({
          error: "Name is too long.",
        });
      }

      const legacyOwner = await prisma.user.findUnique({
        where: {
          email: "legacy-owner@assistly.local",
        },
      });

      if (!legacyOwner || legacyOwner.passwordHash) {
        return res.status(409).json({
          error: "Owner setup has already been completed or is unavailable.",
        });
      }

      const existingUser = await prisma.user.findUnique({
        where: { email },
      });

      if (existingUser && existingUser.id !== legacyOwner.id) {
        return res.status(409).json({
          error: "That email address is already registered.",
        });
      }

      const passwordHash = await bcrypt.hash(password, 12);

      const setupResult = await prisma.$transaction(async (tx) => {
        const update = await tx.user.updateMany({
          where: {
            id: legacyOwner.id,
            passwordHash: null,
          },
          data: {
            email,
            name: name || null,
            passwordHash,
            role: "OWNER",
          },
        });

        if (update.count !== 1) {
          return { conflict: true };
        }

        const owner = await tx.user.findUnique({
          where: { id: legacyOwner.id },
          select: {
            id: true,
            email: true,
            name: true,
            role: true,
            passwordHash: true,
          },
        });

        if (!owner || owner.passwordHash !== passwordHash) {
          throw new Error("Owner verification failed.");
        }

        const token = jwt.sign(
          { sub: owner.id },
          process.env.AUTH_SECRET,
          {
            expiresIn: "8h",
            issuer: ISSUER,
            audience: AUDIENCE,
          }
        );

        const tokenHash = crypto
          .createHash("sha256")
          .update(token)
          .digest("hex");

        await tx.authSession.create({
          data: {
            tokenHash,
            userId: owner.id,
            expiresAt: new Date(Date.now() + SESSION_DURATION),
          },
        });

        return { owner, token };
      });

      if (setupResult.conflict) {
        return res.status(409).json({
          error: "Owner setup has already been completed.",
        });
      }

      res.cookie(COOKIE_NAME, setupResult.token, {
        ...cookieOptions(),
        maxAge: SESSION_DURATION,
      });

      return res.status(201).json({
        message: "Owner account created successfully.",
        user: safeUser(setupResult.owner),
      });

    } catch (error) {
      console.error("Owner setup failed:", error);

      return res.status(500).json({
        error: "Owner setup failed.",
      });
    }
  });

  router.post("/login", limiter, async (req, res) => {
    try {
      const email =
        typeof req.body?.email === "string"
          ? req.body.email.trim().toLowerCase()
          : "";

      const password =
        typeof req.body?.password === "string"
          ? req.body.password
          : "";

      if (!email || !password) {
        return res.status(400).json({
          error: "Email and password are required.",
        });
      }

      const user = await prisma.user.findUnique({
        where: { email },
      });

      const validPassword =
        user?.passwordHash &&
        await bcrypt.compare(password, user.passwordHash);

      if (!validPassword) {
        return res.status(401).json({
          error: "Invalid email or password.",
        });
      }

      await createSession(res, user);

      return res.json({
        message: "Login successful.",
        user: safeUser(user),
      });
    } catch (error) {
      console.error("Login failed:", error);

      return res.status(500).json({
        error: "Login failed.",
      });
    }
  });

  router.get("/me", requireAuth, (req, res) => {
    return res.json({
      user: safeUser(req.user),
    });
  });

  router.post("/logout", async (req, res) => {
    try {
      const token = req.cookies?.[COOKIE_NAME];

      if (token) {
        const tokenHash = crypto
          .createHash("sha256")
          .update(token)
          .digest("hex");

        await prisma.authSession.deleteMany({
          where: { tokenHash },
        });
      }

      res.clearCookie(COOKIE_NAME, cookieOptions());

      return res.json({
        message: "Logged out successfully.",
      });
    } catch (error) {
      console.error("Logout failed:", error);

      return res.status(500).json({
        error: "Logout failed.",
      });
    }
  });

  return {
    router,
    requireAuth,
  };
}

module.exports = {
  createAuthModule,
};
