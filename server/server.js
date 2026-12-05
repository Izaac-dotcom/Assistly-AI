const fs = require("fs");
const path = require("path");

require("dotenv").config();

const express = require("express");
const cookieParser = require("cookie-parser");
const helmet = require("helmet");
const { GoogleGenAI } = require("@google/genai");
const { PrismaClient } = require("@prisma/client");
const { createAuthModule } = require("./auth");
const { createGeminiRetry, getGeminiErrorType } = require("./geminiRetry");

const app = express();
const PORT = 3001;
const prisma = new PrismaClient();
const { router: authRouter, requireAuth } = createAuthModule(prisma);

// ============================================================
// CONFIGURATION
// ============================================================

const GEMINI_MODEL =
  process.env.GEMINI_MODEL || "gemini-3.6-flash";

const tasksFile = path.join(__dirname, "tasks.json");
const calendarFile = path.join(__dirname, "calendar.json");
const projectsFile = path.join(__dirname, "projects.json");

// ============================================================
// DATA
// ============================================================

let tasks = [];
let calendar = [];
let projects = [];


let pendingProjectDescription = null;

// ============================================================
// LOAD DATA
// ============================================================

function loadJsonFile(file, fallback) {
  try {
    if (!fs.existsSync(file)) {
      return fallback;
    }

    const raw = fs.readFileSync(file, "utf8");

    if (!raw.trim()) {
      return fallback;
    }

    return JSON.parse(raw);
  } catch (error) {
    console.error(`Could not load ${file}:`, error);
    return fallback;
  }
}

tasks = loadJsonFile(tasksFile, []);
calendar = loadJsonFile(calendarFile, []);
projects = loadJsonFile(projectsFile, []);

// ============================================================
// SAVE DATA
// ============================================================

function saveTasks() {
  fs.writeFileSync(
    tasksFile,
    JSON.stringify(tasks, null, 2)
  );
}

function saveCalendar() {
  fs.writeFileSync(
    calendarFile,
    JSON.stringify(calendar, null, 2)
  );
}

function saveProjects() {
  fs.writeFileSync(
    projectsFile,
    JSON.stringify(projects, null, 2)
  );
}

// ============================================================
// AI
// ============================================================

const ai = new GoogleGenAI({
  apiKey: process.env.AI_API_KEY,
});

const generateContentWithRetry = createGeminiRetry((request) => ai.models.generateContent(request));
console.log(
  "API key loaded:",
  !!process.env.AI_API_KEY
);

console.log(
  "Gemini model:",
  GEMINI_MODEL
);

// ============================================================
// EXPRESS
// ============================================================

app.use(
  helmet({
    contentSecurityPolicy:
      process.env.NODE_ENV === "production" ? undefined : false,
  })
);

app.use(cookieParser());
app.use(express.json({ limit: "32kb" }));

const allowedOrigins = new Set(
  (process.env.APP_ORIGIN || "").split(",").map((value) => value.trim()).filter(Boolean)
);

app.use((req, res, next) => {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) return next();

  const origin = req.get("origin");
  if (!origin) return res.status(403).json({ error: "Request origin is required." });

  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return res.status(403).json({ error: "Invalid request origin." });
  }

  const configured = allowedOrigins.has(parsed.origin);
  const localDev = process.env.NODE_ENV !== "production" &&
    ["http://localhost:5173", "http://127.0.0.1:5173"].includes(parsed.origin);
  if (!configured && !localDev) {
    return res.status(403).json({ error: "Request origin is not allowed." });
  }

  next();
});


// Authentication endpoints only. Application data routes remain unchanged.
app.use("/api/auth", authRouter);

// ============================================================
// HELPERS
// ============================================================

function cleanText(value) {
  return String(value || "")
    .trim()
    .replace(/[.!?]+$/, "")
    .trim();
}

function getTodayDate() {
  const now = new Date();

  return now.toISOString().split("T")[0];
}

function getTomorrowDate() {
  const tomorrow = new Date();

  tomorrow.setDate(
    tomorrow.getDate() + 1
  );

  return tomorrow
    .toISOString()
    .split("T")[0];
}

function parseTime(text) {
  const match = String(text || "").match(
    /(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i
  );

  if (!match) {
    return null;
  }

  let hour = parseInt(match[1], 10);
  const minute = match[2] || "00";
  const period = match[3].toLowerCase();

  if (hour < 1 || hour > 12) {
    return null;
  }

  if (period === "pm" && hour !== 12) {
    hour += 12;
  }

  if (period === "am" && hour === 12) {
    hour = 0;
  }

  return `${String(hour).padStart(2, "0")}:${minute}`;
}

function parseRelativeDate(text) {
  const lower = String(text || "").toLowerCase();

  if (lower.includes("today")) {
    return getTodayDate();
  }

  if (lower.includes("tomorrow")) {
    return getTomorrowDate();
  }

  return null;
}

function findProjectByName(name, userProjects) {
  const normalized = cleanText(name).toLowerCase();

  return userProjects.find(
    (project) =>
      project.name.toLowerCase() === normalized
  );
}

function findProjectMentionedInMessage(message, userProjects) {
  const lower = message.toLowerCase();

  return userProjects.find((project) =>
    lower.includes(project.name.toLowerCase())
  );
}

function getMostRecentActiveProject(userProjects) {
  const activeProjects = userProjects.filter(
    (project) => project.status === "active"
  );

  if (activeProjects.length > 0) {
    return activeProjects[activeProjects.length - 1];
  }

  return userProjects.length > 0
    ? userProjects[userProjects.length - 1]
    : null;
}

function getProjectProgress(project) {
  const total = project.tasks.length;

  const completed = project.tasks.filter(
    (task) => task.completed
  ).length;

  const progress =
    total === 0
      ? 0
      : Math.round((completed / total) * 100);

  return {
    total,
    completed,
    progress,
  };
}

function getNextProjectTask(project) {
  return project.tasks.find(
    (task) => !task.completed
  );
}

function getProjectTaskHistory(project) {
  return project.tasks
    .filter(
      (task) =>
        task.completed &&
        task.output
    )
    .map(
      (task, index) =>
        `${index + 1}. ${task.title}\n\n${task.output}`
    )
    .join("\n\n------------------------------\n\n");
}

function stripTaskStatus(text) {
  return String(text || "")
    .replace(
      /^\s*TASK_STATUS\s*:\s*(COMPLETE|NEEDS_INFO)\s*$/gim,
      ""
    )
    .trim();
}

function parseTaskStatus(text) {
  const match = String(text || "").match(
    /TASK_STATUS\s*:\s*(COMPLETE|NEEDS_INFO)/i
  );

  if (!match) {
    return null;
  }

  return match[1].toUpperCase();
}

// ============================================================
// ROOT
// ============================================================

app.get("/", (req, res) => {
  res.json({
    message: "Assistly AI backend is running!",
  });
});

// ============================================================
// PROJECT API
// All application data routes require authentication and enforce ownership.

function serializeProject(project) {
  return {
    ...project,
    id: Number(project.id),
    tasks: project.tasks.map((task) => ({
      ...task,
      id: Number(task.id),
      projectId: Number(task.projectId),
    })),
  };
}

async function loadUserChatState(ownerId) {
  const [
    projectRecords,
    taskRecords,
    calendarRecords,
    sessionState,
  ] = await Promise.all([
    prisma.project.findMany({
      where: { ownerId },
      include: { tasks: true },
      orderBy: { id: "asc" },
    }),
    prisma.task.findMany({
      where: { ownerId },
      orderBy: { id: "asc" },
    }),
    prisma.calendarEvent.findMany({
      where: { ownerId },
      orderBy: { id: "asc" },
    }),
    prisma.userSessionState.findUnique({
      where: { userId: ownerId },
    }),
  ]);

  return {
    userProjects: projectRecords.map(serializeProject),
    userTasks: taskRecords.map((task) => ({
      ...task,
      id: Number(task.id),
    })),
    userCalendar: calendarRecords.map((event) => ({
      ...event,
      id: Number(event.id),
    })),
    sessionState,
  };
}

app.get("/api/projects", requireAuth, async (req, res) => {
  try {
    const records = await prisma.project.findMany({
      where: { ownerId: req.user.id },
      include: { tasks: true },
      orderBy: { id: "asc" },
    });

    return res.json({
      projects: records.map(serializeProject),
    });
  } catch (error) {
    console.error("Project retrieval failed:", error);
    return res.status(500).json({ error: "Could not load projects." });
  }
});

app.get("/api/conversations/latest", requireAuth, async (req, res) => {
  try {
    const conversation = await prisma.conversation.findFirst({
      where: { userId: req.user.id },
      orderBy: { updatedAt: "desc" },
      include: {
        messages: { orderBy: { createdAt: "asc" } },
      },
    });
app.get("/api/conversations", requireAuth, async (req, res) => {
  try {
    const records = await prisma.conversation.findMany({
      where: { userId: req.user.id },
      orderBy: { updatedAt: "desc" },
      select: {
        id: true,
        title: true,
        updatedAt: true,
      },
    });

    return res.json({ conversations: records });
  } catch (error) {
    console.error("Conversation list retrieval failed:", error);
    return res.status(500).json({
      error: "Could not load conversations.",
    });
  }
});
    return res.json({
      conversation: conversation
        ? {
          id: conversation.id,
          messages: conversation.messages.map((item) => ({
            role: item.role,
            text: item.content,
          })),
        }
        : null,
    });
  } catch (error) {
    console.error("Conversation retrieval failed:", error);
    return res.status(500).json({
      error: "Could not load conversation history.",
    });
  }
});
app.get("/api/conversations/:id", requireAuth, async (req, res) => {
  try {
    const conversation = await prisma.conversation.findFirst({
      where: {
        id: req.params.id,
        userId: req.user.id,
      },
      include: {
        messages: {
          orderBy: { createdAt: "asc" },
        },
      },
    });

    if (!conversation) {
      return res.status(404).json({
        error: "Conversation not found.",
      });
    }

    return res.json({
      conversation: {
        id: conversation.id,
        messages: conversation.messages.map((item) => ({
          role: item.role,
          text: item.content,
        })),
      },
    });
  } catch (error) {
    console.error("Conversation retrieval failed:", error);
    return res.status(500).json({
      error: "Could not open conversation.",
    });
  }
});
// ============================================================
// TASK API
// ============================================================

app.get("/api/tasks", requireAuth, async (req, res) => {
  try {
    const records = await prisma.task.findMany({
      where: { ownerId: req.user.id },
      orderBy: { id: "asc" },
    });

    return res.json({
      tasks: records.map((task) => ({
        ...task,
        id: Number(task.id),
      })),
    });
  } catch (error) {
    console.error("Task retrieval failed:", error);
    return res.status(500).json({ error: "Could not load tasks." });
  }
});

app.post("/api/tasks", requireAuth, async (req, res) => {
  try {
    const title =
      typeof req.body?.title === "string" ? req.body.title.trim() : "";

    if (!title) {
      return res.status(400).json({
        error: "Task title is required.",
      });
    }

    const task = await prisma.task.create({
      data: {
        id: BigInt(Date.now()),
        ownerId: req.user.id,
        title,
        completed: false,
        createdAt: new Date().toISOString(),
      },
    });

    return res.json({
      reply: 'Done! I\'ve added "' + task.title + '" to your tasks.',
      task: {
        ...task,
        id: Number(task.id),
      },
    });
  } catch (error) {
    console.error("Task creation failed:", error);
    return res.status(500).json({ error: "Could not create task." });
  }
});

app.patch("/api/tasks/:id", requireAuth, async (req, res) => {
  try {
    const rawId = req.params.id;

    if (!/^\d+$/.test(rawId)) {
      return res.status(400).json({ error: "Invalid task ID." });
    }

    const taskId = BigInt(rawId);
    if (typeof req.body?.completed !== "boolean") {
      return res.status(400).json({ error: "Completed must be a Boolean." });
    }
    const completed = req.body.completed;

    const result = await prisma.task.updateMany({
      where: {
        id: taskId,
        ownerId: req.user.id,
      },
      data: {
        completed,
        completedAt: completed ? new Date().toISOString() : null,
      },
    });

    if (result.count === 0) {
      return res.status(404).json({ error: "Task not found." });
    }

    const task = await prisma.task.findFirst({
      where: {
        id: taskId,
        ownerId: req.user.id,
      },
    });

    return res.json({
      message: completed
        ? "Task completed."
        : "Task marked incomplete.",
      task: {
        ...task,
        id: Number(task.id),
      },
    });
  } catch (error) {
    console.error("Task update failed:", error);
    return res.status(500).json({ error: "Could not update task." });
  }
});

app.patch(
  "/api/projects/:projectId/tasks/:taskId",
  requireAuth,
  async (req, res) => {
    try {
      const rawProjectId = req.params.projectId;
      const rawTaskId = req.params.taskId;

      if (!/^\d+$/.test(rawProjectId) || !/^\d+$/.test(rawTaskId)) {
        return res.status(400).json({ error: "Invalid project or task ID." });
      }

      const projectId = BigInt(rawProjectId);
      const taskId = BigInt(rawTaskId);
      if (typeof req.body?.completed !== "boolean") {
        return res.status(400).json({ error: "Completed must be a Boolean." });
      }
      const completed = req.body.completed;

      const project = await prisma.project.findFirst({
        where: {
          id: projectId,
          ownerId: req.user.id,
        },
        include: { tasks: true },
      });

      if (!project) {
        return res.status(404).json({ error: "Project not found." });
      }

      const projectTask = project.tasks.find(
        (task) => task.id === taskId
      );

      if (!projectTask) {
        return res.status(404).json({
          error: "Project task not found.",
        });
      }

      const taskUpdate = await prisma.projectTask.updateMany({
        where: { id: taskId, projectId },
        data: {
          completed,
          completedAt: completed ? new Date().toISOString() : null,
        },
      });

      if (taskUpdate.count === 0) {
        return res.status(404).json({ error: "Project task not found." });
      }

      const updatedProject = await prisma.project.findFirst({
        where: {
          id: projectId,
          ownerId: req.user.id,
        },
        include: { tasks: true },
      });

      return res.json({
        message: completed
          ? "Project task completed."
          : "Project task marked incomplete.",
        project: serializeProject(updatedProject),
      });
    } catch (error) {
      console.error("Project task update failed:", error);
      return res.status(500).json({
        error: "Could not update project task.",
      });
    }
  }
);

// CHAT
// ============================================================

app.post("/api/chat", requireAuth, async (req, res) => {
  const { message, conversationId } = req.body;

  if (!message || !message.trim()) {
    return res.json({
      reply: "Please enter a message.",
    });
  }

  const lowerMessage = message
    .toLowerCase()
    .trim();
  // ========================================================
  try {
    const ownerId = req.user.id;

    const {
      userProjects,
      userTasks,
      userCalendar,
      sessionState,
    } = await loadUserChatState(ownerId);

    const pendingProjectDescription = sessionState?.pendingProjectId
      ? { projectId: Number(sessionState.pendingProjectId) }
      : null;

    // PENDING PROJECT DESCRIPTION
    if (pendingProjectDescription) {
      const project = userProjects.find(
        (item) => item.id === pendingProjectDescription.projectId
      );

      if (project) {
        await prisma.project.updateMany({
          where: {
            id: BigInt(project.id),
            ownerId,
          },
          data: {
            description: message.trim(),
          },
        });

        project.description = message.trim();

        await prisma.userSessionState.update({
          where: { userId: ownerId },
          data: {
            pendingProjectId: null,
            pendingProjectDescription: null,
          },
        });

        return res.json({
          reply:
            `Got it! I've saved that as the description for "${project.name}".\\n\\n` +
            `Description: ${project.description}\\n\\n` +
            `You can now ask me to plan the project.`,
          project,
        });
      }

      await prisma.userSessionState.update({
        where: { userId: ownerId },
        data: {
          pendingProjectId: null,
          pendingProjectDescription: null,
        },
      });
    }

    // ========================================================
    // VIEW CALENDAR
    // ========================================================

    if (
      lowerMessage.includes(
        "what's on my calendar"
      ) ||
      lowerMessage.includes(
        "whats on my calendar"
      ) ||
      lowerMessage.includes(
        "show my calendar"
      ) ||
      lowerMessage.includes(
        "view my calendar"
      )
    ) {
      if (userCalendar.length === 0) {
        return res.json({
          reply: "Your calendar is empty.",
        });
      }

      const calendarList = userCalendar
        .map((event, index) => {
          let details = event.title;

          if (event.date) {
            details += ` — ${event.date}`;
          }

          if (event.time) {
            details += ` at ${event.time}`;
          }

          return `${index + 1}. ${details}`;
        })
        .join("\n");

      return res.json({
        reply:
          `Here is your calendar:\n${calendarList}`,
        calendar: userCalendar,
      });
    }

    // ========================================================
    // SCHEDULE EVENT
    // ========================================================

    if (
      lowerMessage.startsWith("schedule") ||
      lowerMessage.startsWith("add an event")
    ) {
      let eventText = message
        .replace(
          /^schedule[:\s]*/i,
          ""
        )
        .replace(
          /^add an event[:\s]*/i,
          ""
        )
        .trim();

      const eventDate =
        parseRelativeDate(message);

      const eventTime =
        parseTime(message);

      eventText = eventText
        .replace(
          /\s+(today|tomorrow)\b.*$/i,
          ""
        )
        .replace(
          /\s+at\s+\d{1,2}(?::\d{2})?\s*(am|pm)\b.*$/i,
          ""
        )
        .replace(/[.!?]+$/, "")
        .trim();

      if (!eventText) {
        return res.json({
          reply:
            "What would you like me to schedule?",
        });
      }

      const savedEvent = await prisma.calendarEvent.create({
        data: {
          id: BigInt(Date.now()),
          ownerId,
          title: eventText,
          date: eventDate,
          time: eventTime,
          createdAt: new Date().toISOString(),
        },
      });

      const event = { ...savedEvent, id: Number(savedEvent.id) };
      userCalendar.push(event);

      return res.json({
        reply:
          `Done! I've scheduled "${event.title}".`,
        event,
      });
    }

    // ========================================================
    // NATURAL LANGUAGE CALENDAR EVENT
    // ========================================================

    if (
      lowerMessage.includes("meeting") ||
      lowerMessage.includes("appointment") ||
      lowerMessage.includes("call") ||
      lowerMessage.includes("event")
    ) {
      const eventDate =
        parseRelativeDate(message);

      const eventTime =
        parseTime(message);

      if (eventDate) {
        let eventTitle = message
          .replace(
            /^i have (a|an)\s+/i,
            ""
          )
          .replace(
            /^i have to\s+/i,
            ""
          )
          .replace(
            /^there is\s+/i,
            ""
          )
          .replace(
            /\s+(today|tomorrow)\b.*$/i,
            ""
          )
          .replace(
            /\s+at\s+\d{1,2}(?::\d{2})?\s*(am|pm)\b.*$/i,
            ""
          )
          .replace(/[.!?]+$/, "")
          .trim();

        if (eventTitle) {
          const savedEvent = await prisma.calendarEvent.create({
            data: {
              id: BigInt(Date.now()),
              ownerId,
              title: eventTitle,
              date: eventDate,
              time: eventTime,
              createdAt: new Date().toISOString(),
            },
          });

          const event = { ...savedEvent, id: Number(savedEvent.id) };
          userCalendar.push(event);

          return res.json({
            reply:
              `I've added "${eventTitle}" to your calendar.`,
            event,
          });
        }
      }
    }

    // ========================================================
    // RESCHEDULE CALENDAR EVENT
    // ========================================================

    if (
      lowerMessage.startsWith(
        "reschedule my event"
      ) ||
      lowerMessage.startsWith(
        "reschedule the event"
      )
    ) {
      const match = message.match(
        /^reschedule (?:my|the) event (.+?) to (.+)$/i
      );

      if (!match) {
        return res.json({
          reply:
            "Tell me which event you want to reschedule and the new time.",
        });
      }

      const oldTitle = cleanText(match[1]);
      const newDetails = match[2].trim();

      const event = userCalendar.find(
        (item) =>
          item.title.toLowerCase() ===
          oldTitle.toLowerCase()
      );

      if (!event) {
        return res.json({
          reply:
            `I couldn't find a calendar event called "${oldTitle}".`,
        });
      }

      const newDate =
        parseRelativeDate(newDetails);

      const newTime =
        parseTime(newDetails);

      if (newDate) {
        event.date = newDate;
      }

      if (newTime) {
        event.time = newTime;
      }

      await prisma.calendarEvent.updateMany({
        where: { id: BigInt(event.id), ownerId },
        data: { date: event.date, time: event.time },
      });

      return res.json({
        reply:
          `Done! I've rescheduled "${event.title}" to ` +
          `${event.date || "the selected date"} ` +
          `${event.time ? `at ${event.time}` : ""}.`,
        event,
      });
    }

    // ========================================================
    // DELETE CALENDAR EVENT
    // ========================================================

    if (
      lowerMessage.startsWith(
        "delete my event"
      ) ||
      lowerMessage.startsWith(
        "delete the event"
      ) ||
      lowerMessage.startsWith(
        "cancel my event"
      ) ||
      lowerMessage.startsWith(
        "cancel the event"
      )
    ) {
      const title = message
        .replace(
          /^delete my event[:\s]*/i,
          ""
        )
        .replace(
          /^delete the event[:\s]*/i,
          ""
        )
        .replace(
          /^cancel my event[:\s]*/i,
          ""
        )
        .replace(
          /^cancel the event[:\s]*/i,
          ""
        )
        .trim();

      const eventIndex = userCalendar.findIndex(
        (event) =>
          event.title.toLowerCase() ===
          title.toLowerCase()
      );

      if (eventIndex === -1) {
        return res.json({
          reply:
            `I couldn't find a calendar event called "${title}".`,
        });
      }

      const deletedEvent =
        userCalendar.splice(eventIndex, 1)[0];

      await prisma.calendarEvent.deleteMany({
        where: { id: BigInt(deletedEvent.id), ownerId },
      });

      return res.json({
        reply:
          `Done! I've deleted "${deletedEvent.title}" from your calendar.`,
      });
    }

    // ========================================================
    // DELETE TASK
    // ========================================================

    if (
      lowerMessage.startsWith(
        "delete my task"
      ) ||
      lowerMessage.startsWith(
        "delete the task"
      )
    ) {
      const title = message
        .replace(
          /^delete my task[:\s]*/i,
          ""
        )
        .replace(
          /^delete the task[:\s]*/i,
          ""
        )
        .trim();

      const taskIndex = userTasks.findIndex(
        (task) =>
          task.title.toLowerCase() ===
          title.toLowerCase()
      );

      if (taskIndex === -1) {
        return res.json({
          reply:
            `I couldn't find a task called "${title}".`,
        });
      }

      const deletedTask =
        userTasks.splice(taskIndex, 1)[0];

      await prisma.task.deleteMany({
        where: { id: BigInt(deletedTask.id), ownerId },
      });

      return res.json({
        reply:
          `Done! I've deleted "${deletedTask.title}".`,
      });
    }

    // ========================================================
    // COMPLETE TASK
    // ========================================================

    if (
      lowerMessage.startsWith(
        "complete my task"
      ) ||
      lowerMessage.startsWith(
        "complete the task"
      ) ||
      lowerMessage.startsWith(
        "complete my "
      )
    ) {
      const title = message
        .replace(
          /^complete my task[:\s]*/i,
          ""
        )
        .replace(
          /^complete the task[:\s]*/i,
          ""
        )
        .replace(
          /^complete my[:\s]*/i,
          ""
        )
        .trim();

      const task = userTasks.find(
        (item) =>
          item.title.toLowerCase() ===
          title.toLowerCase()
      );

      if (!task) {
        return res.json({
          reply:
            `I couldn't find a task called "${title}".`,
        });
      }

      task.completed = true;
      task.completedAt = new Date().toISOString();

      await prisma.task.updateMany({
        where: { id: BigInt(task.id), ownerId },
        data: {
          completed: true,
          completedAt: task.completedAt,
        },
      });

      return res.json({
        reply:
          `Done! I've marked "${task.title}" as completed.`,
        task,
      });
    }

    // ========================================================
    // VIEW TASKS
    // ========================================================

    if (
      lowerMessage.includes(
        "what are my tasks"
      ) ||
      lowerMessage.includes(
        "show my tasks"
      ) ||
      lowerMessage.includes(
        "list my tasks"
      )
    ) {
      if (userTasks.length === 0) {
        return res.json({
          reply:
            "You don't have any tasks yet.",
        });
      }

      const taskList = userTasks
        .map(
          (task, index) =>
            `${index + 1}. ${task.title} — ${task.completed
              ? "Completed"
              : "Not completed"
            }`
        )
        .join("\n");

      return res.json({
        reply:
          `Here are your tasks:\n${taskList}`,
        tasks: userTasks,
      });
    }

    // ========================================================
    // NATURAL LANGUAGE TASK
    // ========================================================

    if (
      lowerMessage.startsWith(
        "i need to "
      ) ||
      lowerMessage.startsWith(
        "i have to "
      ) ||
      lowerMessage.startsWith(
        "remind me to "
      ) ||
      lowerMessage.startsWith(
        "don't let me forget to "
      )
    ) {
      const title = message
        .replace(
          /^i need to\s+/i,
          ""
        )
        .replace(
          /^i have to\s+/i,
          ""
        )
        .replace(
          /^remind me to\s+/i,
          ""
        )
        .replace(
          /^don't let me forget to\s+/i,
          ""
        )
        .replace(/[.!?]+$/, "")
        .trim();

      if (title) {
        const savedTask = await prisma.task.create({
          data: {
            id: BigInt(Date.now()),
            ownerId,
            title,
            completed: false,
            createdAt: new Date().toISOString(),
          },
        });

        const task = { ...savedTask, id: Number(savedTask.id) };
        userTasks.push(task);

        return res.json({
          reply:
            `I've added "${title}" to your tasks.`,
          task,
        });
      }
    }

    // ========================================================
    // ADD TASK TO PROJECT
    // ========================================================

    if (
      lowerMessage.startsWith("add ") &&
      lowerMessage.includes(" to my ") &&
      lowerMessage.includes(" project")
    ) {
      const match = message.match(
        /^add\s+(.+?)\s+to\s+my\s+(.+?)\s+project[.!?]*$/i
      );

      if (match) {
        const taskTitle =
          match[1].trim();

        const projectName =
          match[2].trim();

        const project =
          findProjectByName(
            projectName,
            userProjects
          );

        if (!project) {
          return res.json({
            reply:
              `I couldn't find a project called "${projectName}".`,
          });
        }

        const savedProjectTask = await prisma.projectTask.create({
          data: {
            id: BigInt(Date.now()),
            projectId: BigInt(project.id),
            title: taskTitle,
            completed: false,
            output: null,
            createdAt: new Date().toISOString(),
          },
        });

        project.tasks.push({
          ...savedProjectTask,
          id: Number(savedProjectTask.id),
          projectId: Number(savedProjectTask.projectId),
        });

        return res.json({
          reply:
            `I've added "${taskTitle}" to the "${project.name}" project.`,
          project,
        });
      }
    }

    // ========================================================
    // ADD TASK
    // ========================================================

    if (
      lowerMessage.startsWith(
        "add a task"
      ) ||
      lowerMessage.startsWith(
        "create a task"
      )
    ) {
      const title = message
        .replace(
          /^add a task[:\s]*/i,
          ""
        )
        .replace(
          /^create a task[:\s]*/i,
          ""
        )
        .trim();

      if (!title) {
        return res.json({
          reply:
            "What task would you like me to add?",
        });
      }

      const savedTask = await prisma.task.create({
        data: {
          id: BigInt(Date.now()),
          ownerId,
          title,
          completed: false,
          createdAt: new Date().toISOString(),
        },
      });

      const task = { ...savedTask, id: Number(savedTask.id) };
      userTasks.push(task);

      return res.json({
        reply:
          `Done! I've added "${title}" to your tasks.`,
        task,
      });
    }

    // ========================================================
    // SET PROJECT DESCRIPTION
    // ========================================================

    if (
      lowerMessage.startsWith(
        "describe my project"
      ) ||
      lowerMessage.startsWith(
        "describe the project"
      )
    ) {
      const match = message.match(
        /^describe (?:my|the) project\s+(.+?)\s+(?:as|:)\s+(.+)$/i
      );

      if (!match) {
        return res.json({
          reply:
            "Use: Describe my project [project name] as [description].",
        });
      }

      const projectName =
        match[1].trim();

      const description =
        match[2].trim();

      const project =
        findProjectByName(
          projectName,
          userProjects
        );

      if (!project) {
        return res.json({
          reply:
            `I couldn't find a project called "${projectName}".`,
        });
      }

      await prisma.project.updateMany({
        where: { id: BigInt(project.id), ownerId },
        data: { description },
      });

      project.description = description;

      return res.json({
        reply:
          `I've updated the description for "${project.name}".\n\n` +
          `Description: ${project.description}`,
        project,
      });
    }

    // ========================================================
    // VIEW ALL PROJECTS
    // ========================================================

    if (
      lowerMessage ===
      "show my projects" ||
      lowerMessage ===
      "view my projects" ||
      lowerMessage ===
      "list my projects"
    ) {
      if (userProjects.length === 0) {
        return res.json({
          reply:
            "You don't have any projects yet.",
          projects: [],
        });
      }

      const projectList = userProjects
        .map((project, index) => {
          const {
            total,
            completed,
            progress,
          } = getProjectProgress(
            project
          );

          const nextTask =
            getNextProjectTask(
              project
            );

          const nextTaskText =
            nextTask
              ? `Next: ${nextTask.title}`
              : "All tasks completed!";

          return (
            `${index + 1}. ${project.name} — ` +
            `${progress}% complete ` +
            `(${completed}/${total})\n` +
            `   ${nextTaskText}`
          );
        })
        .join("\n");

      return res.json({
        reply:
          `Your Projects:\n\n${projectList}`,
        projects: userProjects,
      });
    }

    // ========================================================
    // VIEW REMAINING PROJECT TASKS
    // ========================================================

    if (
      lowerMessage.startsWith(
        "what's left to do on"
      ) ||
      lowerMessage.startsWith(
        "what is left to do on"
      ) ||
      lowerMessage.startsWith(
        "what's left on"
      )
    ) {
      const projectName = message
        .replace(
          /^what's left to do on[:\s]*/i,
          ""
        )
        .replace(
          /^what is left to do on[:\s]*/i,
          ""
        )
        .replace(
          /^what's left on[:\s]*/i,
          ""
        )
        .replace(/[.!?]+$/, "")
        .trim();

      const project =
        findProjectByName(
          projectName,
          userProjects
        );

      if (!project) {
        return res.json({
          reply:
            `I couldn't find a project called "${projectName}".`,
        });
      }

      const remainingTasks =
        project.tasks.filter(
          (task) => !task.completed
        );

      if (remainingTasks.length === 0) {
        return res.json({
          reply:
            `There are no remaining tasks in "${project.name}". The project is complete!`,
          project,
        });
      }

      const taskList =
        remainingTasks
          .map(
            (task, index) =>
              `${index + 1}. ${task.title}`
          )
          .join("\n");

      return res.json({
        reply:
          `Here's what's left to do on "${project.name}":\n\n${taskList}`,
        project,
      });
    }

    // ========================================================
    // WORK ON NEXT PROJECT TASK
    // ========================================================

    if (
      lowerMessage.includes(
        "work on the next task"
      ) ||
      lowerMessage.includes(
        "work on next task"
      ) ||
      lowerMessage.includes(
        "start the next task"
      ) ||
      lowerMessage.includes(
        "start next task"
      ) ||
      lowerMessage.includes(
        "complete and deliver the project"
      ) ||
      lowerMessage.includes(
        "complete and deliver my project"
      ) ||
      lowerMessage.includes(
        "finish and deliver the project"
      ) ||
      lowerMessage.includes(
        "finish the project"
      ) ||
      lowerMessage.includes(
        "deliver the project"
      )
    ) {
      const isFinalDeliveryCommand =
        lowerMessage.includes(
          "complete and deliver the project"
        ) ||
        lowerMessage.includes(
          "complete and deliver my project"
        ) ||
        lowerMessage.includes(
          "finish and deliver the project"
        ) ||
        lowerMessage.includes(
          "finish the project"
        ) ||
        lowerMessage.includes(
          "deliver the project"
        );

      let project = null;

      // ------------------------------------------------------
      // Find project
      // ------------------------------------------------------

      if (isFinalDeliveryCommand) {
        project =
          findProjectMentionedInMessage(
            message,
            userProjects
          );

        if (!project) {
          project =
            getMostRecentActiveProject(userProjects);
        }
      } else {
        let projectName = message
          .replace(
            /^.*?next task(?:\s+for|\s+on)?[:\s]*/i,
            ""
          )
          .replace(/[.!?]+$/, "")
          .trim();

        project =
          findProjectByName(
            projectName,
            userProjects
          );

        // If only one project exists,
        // automatically use it.
        if (
          !project &&
          userProjects.length === 1
        ) {
          project = userProjects[0];
        }

        // Otherwise use the project
        // explicitly mentioned.
        if (!project) {
          project =
            findProjectMentionedInMessage(
              message,
              userProjects
            );
        }
      }

      if (!project) {
        return res.json({
          reply:
            "I couldn't determine which project you want me to work on.",
        });
      }

      // ------------------------------------------------------
      // Find next task
      // ------------------------------------------------------

      const nextTask =
        getNextProjectTask(
          project
        );

      if (!nextTask) {
        return res.json({
          reply:
            `All tasks in "${project.name}" are already completed!`,
          project,
        });
      }

      // ------------------------------------------------------
      // Previous work
      // ------------------------------------------------------

      const completedTaskHistory =
        getProjectTaskHistory(
          project
        );

      // ------------------------------------------------------
      // Final delivery detection
      // ------------------------------------------------------

      const isFinalDeliveryTask =
        nextTask.title
          .toLowerCase()
          .includes("complete") &&
        nextTask.title
          .toLowerCase()
          .includes("deliver");

      // ------------------------------------------------------
      // Prompt
      // ------------------------------------------------------

      let taskPrompt =
        `You are Assistly AI, an AI employee working on a project.\n\n` +

        `PROJECT NAME:\n${project.name}\n\n` +

        `PROJECT DESCRIPTION:\n` +
        `${project.description || "No description provided."}\n\n` +

        `PROJECT CONTEXT:\n` +
        `${project.context || "No additional context provided."}\n\n` +

        `CURRENT TASK:\n` +
        `${nextTask.title}\n\n` +

        `PREVIOUS COMPLETED WORK:\n` +
        `${completedTaskHistory ||
        "No previous completed task outputs are available."
        }\n\n`;

      if (isFinalDeliveryTask) {
        taskPrompt +=
          `FINAL DELIVERY INSTRUCTIONS:\n` +
          `You are performing the final project task.\n\n` +

          `Use ALL useful completed task outputs above as source material.\n` +

          `Do NOT ask the user to repeat project information that already exists above.\n` +

          `Do NOT say you lack access to previous task outputs.\n` +

          `Consolidate the previous work into a professional final Project Delivery & Completion Report.\n\n` +

          `The report should include:\n` +
          `1. Project overview\n` +
          `2. Project goals\n` +
          `3. Completed tasks\n` +
          `4. Major deliverables\n` +
          `5. Important findings\n` +
          `6. Recommendations\n` +
          `7. Project status\n` +
          `8. Completion summary\n\n` +

          `IMPORTANT:\n` +
          `You may say the project work is complete only if all project tasks will be completed after this task.\n` +

          `Do NOT claim that you uploaded, emailed, deployed, submitted, or physically delivered anything unless an actual tool performed that action.\n\n`;
      } else {
        taskPrompt +=
          `TASK INSTRUCTIONS:\n` +

          `Complete the current task using the project description, context, and previous completed work.\n\n` +

          `If previous task outputs contain useful information, build directly on them.\n\n` +

          `Do NOT ask the user for information that is already available in the project description, project context, previous task outputs, or current task.\n\n` +

          `Do not restart work that has already been completed.\n\n` +

          `Complete the task as helpfully and professionally as possible.\n\n` +

          `Only say information is genuinely required if the task truly cannot be completed without it.\n\n` +

          `Do not claim to perform real-world actions that you cannot actually perform.\n\n`;
      }

      // ------------------------------------------------------
      // Explicit task status instruction
      // ------------------------------------------------------

      taskPrompt +=
        `TASK STATUS REQUIREMENT:\n` +
        `At the very end of your response, write exactly ONE of these lines:\n\n` +
        `TASK_STATUS: COMPLETE\n` +
        `or\n` +
        `TASK_STATUS: NEEDS_INFO\n\n` +

        `Use TASK_STATUS: COMPLETE when you have produced a useful deliverable for the current task.\n` +

        `Use TASK_STATUS: NEEDS_INFO only when genuinely necessary information prevents meaningful completion.\n\n`;

      // ------------------------------------------------------
      // AI request
      // ------------------------------------------------------

      const taskResponse =
        await generateContentWithRetry({
          model: GEMINI_MODEL,

          systemInstruction:
            "You are Assistly AI, an AI employee. " +
            "Perform project tasks carefully. " +
            "Use existing project information before asking questions. " +
            "Produce useful work. " +
            "Never falsely claim real-world actions.",

          contents: taskPrompt,
        });

      const rawTaskOutput =
        taskResponse.text || "";

      const taskStatus =
        parseTaskStatus(
          rawTaskOutput
        );

      const cleanOutput =
        stripTaskStatus(
          rawTaskOutput
        );

      nextTask.output =
        cleanOutput;

      // ------------------------------------------------------
      // Determine completion
      // ------------------------------------------------------

      if (
        taskStatus === "COMPLETE"
      ) {
        nextTask.completed =
          true;

        nextTask.completedAt =
          new Date().toISOString();
      } else if (
        taskStatus === "NEEDS_INFO"
      ) {
        nextTask.completed =
          false;
      } else {
        // If Gemini forgot the marker,
        // judge based on whether it produced
        // meaningful output instead of looking
        // for random phrases like "please provide".
        nextTask.completed =
          cleanOutput.length >= 100;
      }

      // ------------------------------------------------------
      // Final project status
      // ------------------------------------------------------

      const allTasksCompleted =
        project.tasks.length > 0 &&
        project.tasks.every(
          (task) => task.completed
        );

      if (allTasksCompleted) {
        project.status =
          "completed";

        project.completedAt =
          new Date().toISOString();
      } else {
        project.status =
          "active";
      }

      await prisma.projectTask.updateMany({
        where: {
          id: BigInt(nextTask.id),
          projectId: BigInt(project.id),
        },
        data: {
          output: cleanOutput,
          completed: nextTask.completed,
          completedAt: nextTask.completedAt || null,
        },
      });

      await prisma.project.updateMany({
        where: {
          id: BigInt(project.id),
          ownerId,
        },
        data: {
          status: project.status,
          completedAt: project.completedAt || null,
        },
      });

      // ------------------------------------------------------
      // Progress
      // ------------------------------------------------------

      const {
        total,
        completed,
        progress,
      } = getProjectProgress(
        project
      );

      const followingTask =
        getNextProjectTask(
          project
        );

      // ------------------------------------------------------
      // Response
      // ------------------------------------------------------

      let reply;

      if (nextTask.completed) {
        reply =
          `Completed "${nextTask.title}" for the "${project.name}" project.\n\n` +
          `${cleanOutput}`;
      } else {
        reply =
          `Worked on "${nextTask.title}" for the "${project.name}" project, but more information is needed before it can be completed.\n\n` +
          `${cleanOutput}`;
      }

      reply +=
        `\n\nProject progress: ${completed}/${total} tasks completed (${progress}%).`;

      if (followingTask) {
        reply +=
          `\nNext task: ${followingTask.title}`;
      } else {
        reply +=
          `\nAll tasks in "${project.name}" are completed!`;
      }

      return res.json({
        reply,
        task: nextTask,
        project,
      });
    }

    // ========================================================
    // NEXT PROJECT TASK
    // ========================================================

    if (
      lowerMessage.includes(
        "next task"
      )
    ) {
      let projectName = message
        .replace(
          /^.*?next task(?:\s+for|\s+on)?[:\s]*/i,
          ""
        )
        .replace(/[.!?]+$/, "")
        .trim();

      let project =
        findProjectByName(
          projectName,
          userProjects
        );

      if (!project && userProjects.length === 1) {
        project = userProjects[0];
      }

      if (!project) {
        project =
          findProjectMentionedInMessage(
            message,
            userProjects
          );
      }

      if (!project) {
        return res.json({
          reply:
            "I couldn't determine which project you mean.",
        });
      }

      const nextTask =
        getNextProjectTask(
          project
        );

      if (!nextTask) {
        return res.json({
          reply:
            `All tasks in "${project.name}" are completed!`,
          project,
        });
      }

      return res.json({
        reply:
          `Your next task for "${project.name}" is: ${nextTask.title}`,
        task: nextTask,
        project,
      });
    }

    // ========================================================
    // VIEW PROJECT
    // ========================================================

    if (
      lowerMessage.startsWith(
        "show my project"
      ) ||
      lowerMessage.startsWith(
        "show the project"
      ) ||
      lowerMessage.startsWith(
        "view my project"
      ) ||
      lowerMessage.startsWith(
        "view the project"
      )
    ) {
      const projectName = message
        .replace(
          /^show my project[:\s]*/i,
          ""
        )
        .replace(
          /^show the project[:\s]*/i,
          ""
        )
        .replace(
          /^view my project[:\s]*/i,
          ""
        )
        .replace(
          /^view the project[:\s]*/i,
          ""
        )
        .replace(/[.!?]+$/, "")
        .trim();

      const project =
        findProjectByName(
          projectName,
          userProjects
        );

      if (!project) {
        return res.json({
          reply:
            `I couldn't find a project called "${projectName}".`,
        });
      }

      const {
        total,
        completed,
        progress,
      } = getProjectProgress(
        project
      );

      if (total === 0) {
        return res.json({
          reply:
            `The "${project.name}" project doesn't have any tasks yet.`,
          project,
        });
      }

      const taskList =
        project.tasks
          .map(
            (task, index) =>
              `${index + 1}. ${task.title} — ${task.completed
                ? "Completed"
                : "Not completed"
              }`
          )
          .join("\n");

      return res.json({
        reply:
          `Project: ${project.name}\n` +
          `Status: ${project.status}\n` +
          `Progress: ${progress}%\n` +
          `${completed}/${total} tasks completed\n\n` +
          `Tasks:\n${taskList}`,
        project,
      });
    }

    // ========================================================
    // COMPLETE PROJECT TASK
    // ========================================================

    if (
      lowerMessage.startsWith("mark ") &&
      lowerMessage.includes(
        " as completed"
      ) &&
      lowerMessage.includes(
        " in my "
      ) &&
      lowerMessage.includes(
        " project"
      )
    ) {
      const match = message.match(
        /^mark\s+(.+?)\s+as\s+completed\s+in\s+my\s+(.+?)\s+project[.!?]*$/i
      );

      if (!match) {
        return res.json({
          reply:
            "Tell me which project task you want to mark as completed.",
        });
      }

      const taskTitle =
        match[1].trim();

      const projectName =
        match[2].trim();

      const project =
        findProjectByName(
          projectName,
          userProjects
        );

      if (!project) {
        return res.json({
          reply:
            `I couldn't find a project called "${projectName}".`,
        });
      }

      const task =
        project.tasks.find(
          (item) =>
            item.title.toLowerCase() ===
            taskTitle.toLowerCase()
        );

      if (!task) {
        return res.json({
          reply:
            `I couldn't find a task called "${taskTitle}" in the "${project.name}" project.`,
        });
      }

      task.completed = true;
      task.completedAt =
        new Date().toISOString();

      const {
        total,
        completed,
        progress,
      } = getProjectProgress(
        project
      );

      const nextTask =
        getNextProjectTask(
          project
        );

      if (total > 0 && completed === total) {
        project.status = "completed";
        project.completedAt = new Date().toISOString();
      } else {
        project.status = "active";
        project.completedAt = null;
      }

      await prisma.projectTask.updateMany({
        where: {
          id: BigInt(task.id),
          projectId: BigInt(project.id),
        },
        data: {
          completed: true,
          completedAt: task.completedAt,
        },
      });

      await prisma.project.updateMany({
        where: {
          id: BigInt(project.id),
          ownerId,
        },
        data: {
          status: project.status,
          completedAt: project.completedAt,
        },
      });

      return res.json({
        reply:
          `Marked "${task.title}" as completed in the "${project.name}" project. ` +
          `${completed}/${total} task(s) completed (${progress}%).` +
          (
            nextTask
              ? ` Next task: ${nextTask.title}`
              : " All tasks are completed!"
          ),
        project,
      });
    }

    // CREATE AND PLAN PROJECT
    // ============================================================

    const requestMatch = message.match(
      /^(?:please\s+)?(?:create|make|build|generate)\s+(?:a\s+)?(?:(?:short|simple|detailed|quick)\s+)?project\s+plan\s+(?:for|to)\s+(.+?)[.!?]*$/i
    );

    if (requestMatch) {
      const countMatch = message.match(/\b(\d{1,2})\s+tasks?\b/i);
      const taskCount = countMatch ? Number(countMatch[1]) : 6;

      if (taskCount < 1 || taskCount > 20) {
        return res.json({
          reply: "Please request between 1 and 20 tasks.",
        });
      }

      const description = requestMatch[1]
        .replace(/\bwith\s+\d{1,2}\s+tasks?\b/i, "")
        .trim();

      if (!description) {
        return res.json({
          reply: "What should the project be about?",
        });
      }

      const planningResponse = await generateContentWithRetry({
        model: GEMINI_MODEL,
        systemInstruction:
          "You are Assistly AI. Return valid JSON only.",
        contents: `Create a practical project plan for: ${description}

Create exactly ${taskCount} specific, logically ordered tasks.

Return only this JSON:
{"projectName":"Project name","tasks":["Task 1","Task 2"]}

The tasks array must contain exactly ${taskCount} task titles.`,
      });

      const planningText = (planningResponse.text || "")
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/, "")
        .trim();

      let plan;

      try {
        plan = JSON.parse(planningText);
      } catch {
        return res.status(500).json({
          reply: "I couldn't create a valid project plan. Please try again.",
        });
      }

      if (!plan || typeof plan !== "object" || Array.isArray(plan)) {
        return res.status(500).json({ reply: "The generated project plan was invalid. Please try again." });
      }

      const projectName = typeof plan.projectName === "string" ? plan.projectName.trim() : "";
      const taskTitles = Array.isArray(plan.tasks)
        ? plan.tasks.map((task) => typeof task === "string" ? task.trim() : "")
        : [];

      if (
        !projectName ||
        taskTitles.length !== taskCount ||
        taskTitles.some((task) => !task)
      ) {
        return res.status(500).json({
          reply: "The generated plan didn't contain the requested number of tasks. Please try again.",
        });
      }

      const existingProject = findProjectByName(
        projectName,
        userProjects
      );

      if (existingProject) {
        return res.json({
          reply: `A project called "${projectName}" already exists.`,
          project: existingProject,
        });
      }

      const createdAt = new Date().toISOString();
      const projectId = BigInt(Date.now());

      const savedProject = await prisma.$transaction(async (tx) => {
        await tx.project.create({
          data: {
            id: projectId,
            ownerId,
            name: projectName,
            description,
            context: "",
            status: "active",
            createdAt,
            completedAt: null,
          },
        });

        await tx.projectTask.createMany({
          data: taskTitles.map((title, index) => ({
            id: projectId + BigInt(index + 1),
            projectId,
            title,
            completed: false,
            output: null,
            dueDate: null,
            createdAt,
          })),
        });

        return tx.project.findUnique({
          where: { id: projectId },
          include: { tasks: true },
        });
      });

      const project = serializeProject(savedProject);
      userProjects.push(project);

      return res.json({
        reply: `I've created "${project.name}" with ${taskCount} tasks. You can find it in Projects.`,
        project,
      });
    }

    // ============================================================
    // PLAN PROJECT
    // ============================================================

    if (
      lowerMessage.startsWith("plan my project") ||
      lowerMessage.startsWith("plan the project") ||
      lowerMessage.startsWith("plan project")
    ) {
      const projectName = message
        .replace(
          /^plan my project[:\s]*/i,
          ""
        )
        .replace(
          /^plan the project[:\s]*/i,
          ""
        )
        .replace(
          /^plan project[:\s]*/i,
          ""
        )
        .replace(/[.!?]+$/, "")
        .trim();

      if (!projectName) {
        return res.json({
          reply:
            "Which project would you like me to plan?",
        });
      }

      const project =
        findProjectByName(projectName, userProjects);

      if (!project) {
        return res.json({
          reply:
            `I couldn't find a project called "${projectName}".`,
        });
      }

      if (project.tasks.length > 0) {
        return res.json({
          reply:
            `The "${project.name}" project already has ${project.tasks.length} task(s). I won't overwrite them.`,
          project,
        });
      }

      // ----------------------------------------------------------
      // Ask Gemini to create a project-specific plan
      // ----------------------------------------------------------

      const planningPrompt =
        `You are Assistly AI, an AI employee planning a project.

PROJECT NAME:
${project.name}

PROJECT DESCRIPTION:
${project.description || "No description provided."}

PROJECT CONTEXT:
${project.context || "No additional context provided."}

Create a practical project plan specifically for this project.

Requirements:
- Create exactly 6 tasks.
- Make the tasks specific to the project.
- Put them in a logical order.
- Start with understanding/requirements.
- Include research or preparation when appropriate.
- Include creation/execution work.
- Include review/testing when appropriate.
- End with final improvements and delivery.
- Do not make the tasks generic unless the project genuinely requires them.

Return ONLY a numbered list like:

1. Task
2. Task
3. Task
4. Task
5. Task
6. Task`;

      const planningResponse =
        await generateContentWithRetry({
          model: GEMINI_MODEL,

          systemInstruction:
            "You are Assistly AI, an AI employee that creates practical project plans.",

          contents: planningPrompt,
        });

      const planningText =
        planningResponse.text || "";

      // ----------------------------------------------------------
      // Convert Gemini's numbered list into project tasks
      // ----------------------------------------------------------

      const planTasks = planningText
        .split("\n")
        .map((line) =>
          line
            .replace(
              /^\s*\d+[\).\:-]\s*/,
              ""
            )
            .trim()
        )
        .filter(Boolean)
        .slice(0, 6);

      if (planTasks.length === 0) {
        return res.status(500).json({
          reply:
            "I couldn't create a project plan right now. Please try again.",
        });
      }

      const createdAt = new Date().toISOString();
      const plannedTasks = planTasks.map((title, index) => ({
        id: Date.now() + index,
        title,
        completed: false,
        output: null,
        dueDate: null,
        createdAt,
      }));

      await prisma.$transaction([
        prisma.projectTask.createMany({
          data: plannedTasks.map((task) => ({
            id: BigInt(task.id),
            projectId: BigInt(project.id),
            title: task.title,
            completed: false,
            output: null,
            dueDate: null,
            createdAt: task.createdAt,
          })),
        }),
        prisma.project.updateMany({
          where: { id: BigInt(project.id), ownerId },
          data: { status: "active", completedAt: null },
        }),
      ]);

      project.tasks = plannedTasks;
      project.status = "active";
      project.completedAt = null;

      const taskList =
        project.tasks
          .map(
            (task, index) =>
              `${index + 1}. ${task.title}`
          )
          .join("\n");

      return res.json({
        reply:
          `I've created a project-specific plan for "${project.name}".\n\n` +
          `Tasks:\n${taskList}`,

        project,
      });
    }

    // ============================================================
    // CREATE PROJECT
    // ============================================================

    if (
      lowerMessage.startsWith("create a project") ||
      lowerMessage.startsWith("create project") ||
      lowerMessage.startsWith("start a project") ||
      lowerMessage.startsWith("start project")
    ) {
      let projectText = message
        .replace(
          /^create a project(?:\s+called)?[:\s]*/i,
          ""
        )
        .replace(
          /^create project(?:\s+called)?[:\s]*/i,
          ""
        )
        .replace(
          /^start a project(?:\s+called)?[:\s]*/i,
          ""
        )
        .replace(
          /^start project(?:\s+called)?[:\s]*/i,
          ""
        )
        .replace(/[.!?]+$/, "")
        .trim();

      if (!projectText) {
        return res.json({
          reply:
            "What would you like to name the project?",
        });
      }

      // ----------------------------------------------------------
      // Extract project name and optional description
      // ----------------------------------------------------------

      let projectName = projectText;
      let description = "";

      const descriptionMatch =
        projectText.match(
          /^(.+?)\s+(?:to|for|about|that|which)\s+(.+)$/i
        );

      if (descriptionMatch) {
        projectName =
          descriptionMatch[1].trim();

        description =
          descriptionMatch[2].trim();
      }

      // Remove trailing punctuation
      projectName =
        projectName
          .replace(/[.!?]+$/, "")
          .trim();

      description =
        description
          .replace(/[.!?]+$/, "")
          .trim();

      // ----------------------------------------------------------
      // Check for duplicate project

      const existingProject = findProjectByName(projectName, userProjects);

      if (existingProject) {
        return res.json({
          reply: `A project called "${projectName}" already exists.`,
          project: existingProject,
        });
      }

      // Create project in PostgreSQL

      const createdProject = await prisma.project.create({
        data: {
          id: BigInt(Date.now()),
          ownerId,
          name: projectName,
          description,
          context: "",
          status: "active",
          createdAt: new Date().toISOString(),
          completedAt: null,
        },
        include: { tasks: true },
      });

      const project = serializeProject(createdProject);
      userProjects.push(project);

      // Response
      // ----------------------------------------------------------

      if (description) {
        return res.json({
          reply:
            `I've created the "${projectName}" project.\n\n` +
            `Project description: ${description}\n\n` +
            `You can now ask me to plan the project.`,

          project,
        });
      }

      await prisma.userSessionState.upsert({
        where: { userId: ownerId },
        create: {
          userId: ownerId,
          pendingProjectId: BigInt(project.id),
          pendingProjectDescription: null,
        },
        update: {
          pendingProjectId: BigInt(project.id),
          pendingProjectDescription: null,
        },
      });

      return res.json({
        reply:
          `I've created the "${projectName}" project.\n\n` +
          `What is the project about? You can tell me the goal, what needs to be done, or any important requirements.`,

        project,
      });
    }

    // ========================================================
    // NORMAL AI CHAT
    // ========================================================

    let conversation;

    if (conversationId) {
      conversation = await prisma.conversation.findFirst({
        where: {
          id: conversationId,
          userId: ownerId,
        },
        include: {
          messages: {
            orderBy: { createdAt: "asc" },
          },
        },
      });

      if (!conversation) {
        return res.status(404).json({
          error: "Conversation not found.",
        });
      }
    } else {
      conversation = await prisma.conversation.findFirst({
        where: { userId: ownerId },
        orderBy: { updatedAt: "desc" },
        include: {
          messages: {
            orderBy: { createdAt: "asc" },
          },
        },
      });
    }

    if (!conversation) {
      conversation = await prisma.conversation.create({
        data: {
          userId: ownerId,
          title: message.trim().slice(0, 80),
        },
        include: { messages: true },
      });
    }

    const conversationHistory = conversation.messages.map((item) => ({
      role: item.role,
      parts: [{ text: item.content }],
    }));

    conversationHistory.push({
      role: "user",
      parts: [{ text: message }],
    });

    const response =
      await generateContentWithRetry({
        model: GEMINI_MODEL,

        systemInstruction:
          "You are Assistly AI, an AI employee for businesses and remote workers. " +
          "You help users organize work, manage tasks and schedules, research information, " +
          "draft professional content, analyze information, plan projects, and solve problems. " +
          "Be helpful, concise, professional, and action-oriented. " +
          "When the user asks for something that requires an Assistly feature, use the available feature logic when possible. " +
          "Do not claim to have performed real-world actions you cannot actually perform.",

        contents:
          conversationHistory,
      });

    await prisma.$transaction([
      prisma.chatMessage.create({
        data: {
          conversationId: conversation.id,
          role: "user",
          content: message,
        },
      }),
      prisma.chatMessage.create({
        data: {
          conversationId: conversation.id,
          role: "model",
          content: response.text || "",
        },
      }),
      prisma.conversation.update({
        where: { id: conversation.id },
        data: {
          updatedAt: new Date(),
          ...(conversation.messages.length === 0 &&
          conversation.title === "New Chat" &&
          message.trim()
            ? { title: message.trim().slice(0, 80) }
            : {}),
        },
      }),
    ]);

    return res.json({
      reply: response.text,
      conversationId: conversation.id,
    });
  } catch (error) {
    console.error("Chat error:", error);

    // Gemini API quota/rate-limit error
    const geminiErrorType = getGeminiErrorType(error);

    if (geminiErrorType === "quota") {
      return res.status(429).json({
        reply:
          "I've reached the current Gemini API usage limit. " +
          "Your Assistly project data is safe. Please try again after the API quota resets.",
        error: "GEMINI_QUOTA_EXCEEDED",
      });
    }

    if (geminiErrorType === "temporary") {
      return res.status(503).json({
        reply:
          "Assistly's AI service is temporarily busy. " +
          "Your request could not be completed. Please try again shortly.",
        error: "AI_SERVICE_TEMPORARILY_UNAVAILABLE",
      });
    }

    // Other Gemini/API errors
    return res.status(500).json({
      reply: "Assistly ran into an AI service error. Please try again.",
      error: "AI_SERVICE_ERROR",
    });
  }
});

// ============================================================
// START SERVER
// ============================================================

app.listen(
  PORT,
  "0.0.0.0",
  () => {
    console.log(
      `Assistly AI backend running on port ${PORT}`
    );
  }
);
app.post("/api/conversations", requireAuth, async (req, res) => {
  try {
    const conversation = await prisma.conversation.create({
      data: {
        userId: req.user.id,
        title: "New Chat",
      },
    });

    return res.status(201).json({
      conversation: {
        id: conversation.id,
        messages: [],
      },
    });
  } catch (error) {
    console.error("Conversation creation failed:", error);
    return res.status(500).json({
      error: "Could not create a new conversation.",
    });
  }
});