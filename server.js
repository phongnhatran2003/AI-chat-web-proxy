
const express = require("express");
const {
  ensureBrowserReady,
  sendMessage,
  closeBrowser
} = require("./browser");
const { ensureGeminiReady, sendGeminiMessage } = require("./gemini");

const app = express();
const port = Number(process.env.PORT || 3000);

app.use(express.json({ limit: "20mb" }));

// ---------- Request queue ----------
// Serialize browser work so both providers use the shared Chrome session safely.

let requestQueue = Promise.resolve();

// Add a browser operation to the shared sequential queue and keep it usable after failures.
function enqueue(task) {
  const result = requestQueue.then(task, task);

  requestQueue = result.catch(() => {});

  return result;
}

// ---------- Chat Completions ----------

// Route a completion request to the selected website provider and shape its response.
app.post("/v1/chat/completions", async (req, res) => {
  const startTime = Date.now();
  const messages = req.body?.messages;
  const model = req.body?.model || "gpt-4o";
  const useGemini = /^gemini/i.test(String(model));

// Summarize content types and image metadata without logging image payloads.
function describeMessageContent(content) {
  if (typeof content === "string") {
    return {
      contentType: "string",
      textLength: content.length
    };
  }

  if (Array.isArray(content)) {
    return {
      contentType: "array",
      parts: content.map((part, index) => {
        const imageUrl =
          typeof part?.image_url === "string"
            ? part.image_url
            : part?.image_url?.url;

        return {
          index,
          type: part?.type || null,
          keys: part && typeof part === "object"
            ? Object.keys(part)
            : [],
          textLength:
            typeof part?.text === "string"
              ? part.text.length
              : 0,
          imageUrlType: typeof imageUrl,
          imageUrlLength:
            typeof imageUrl === "string"
              ? imageUrl.length
              : 0,
          imageIsDataUrl:
            typeof imageUrl === "string" &&
            imageUrl.startsWith("data:"),
          imageMime:
            typeof imageUrl === "string"
              ? imageUrl.match(/^data:([^;,]+)/)?.[1] || null
              : null
        };
      })
    };
  }

  if (content && typeof content === "object") {
    return {
      contentType: "object",
      keys: Object.keys(content)
    };
  }

  return {
    contentType: typeof content
  };
}

// Build a bounded diagnostic preview of message content for request logs.
function inspectContent(content) {
  if (Array.isArray(content)) {
    return content.map((part, index) => {
      if (!part || typeof part !== "object") {
        return { index, valueType: typeof part };
      }

      const result = {
        index,
        type: part.type,
        keys: Object.keys(part)
      };

      if (typeof part.text === "string") {
        result.textLength = part.text.length;
        result.textPreview = part.text.slice(0, 150);
      }

      if (part.image_url) {
        result.imageUrlType = typeof part.image_url;

        if (typeof part.image_url === "object") {
          result.imageUrlKeys = Object.keys(part.image_url);
          result.urlType = typeof part.image_url.url;
          result.urlLength =
            typeof part.image_url.url === "string"
              ? part.image_url.url.length
              : 0;
          result.isDataUrl =
            typeof part.image_url.url === "string" &&
            part.image_url.url.startsWith("data:");
        }
      }

      return result;
    });
  }

  if (content && typeof content === "object") {
    return {
      objectKeys: Object.keys(content),
      preview: JSON.stringify(content, (key, value) => {
        if (
          typeof value === "string" &&
          value.startsWith("data:")
        ) {
          return `[IMAGE DATA OMITTED: ${value.length} chars]`;
        }
        return value;
      }).slice(0, 1500)
    };
  }

  return {
    valueType: typeof content,
    preview: String(content).slice(0, 150)
  };
}

console.log(
  "[REQUEST SHAPE FULL]",
  JSON.stringify(
    {
      messages: messages?.map((m, i) => ({
        index: i,
        role: m.role,
        content: inspectContent(m.content)
      }))
    },
    null,
    2
  )
);

  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({
      error: {
        message: "Missing or invalid messages",
        type: "invalid_request_error",
        code: "missing_messages"
      }
    });
  }

  try {
    console.log("Request received");

    const reply = await enqueue(async () => {
      if (useGemini) {
        console.log("Processing request in Gemini Temporary Chat");
        return await sendGeminiMessage(messages);
      }

      await ensureBrowserReady();

      console.log("Processing request in Temporary Chat");

      return await sendMessage(messages);
    });

    const responseData = {
      id: "chatcmpl-localproxy",
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: reply
          },
          finish_reason: "stop"
        }
      ],
      usage: {
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0
      }
    };

    console.log(
      `Request completed in ${Date.now() - startTime} ms`
    );

    return res.json(responseData);

  } catch (err) {
    console.error("Request failed:", err);

    return res.status(err.status || 500).json({
      error: {
        message: err.message || "Internal server error",
        type: err.type || "server_error",
        code: err.code || "internal_error"
      }
    });
  }
});

// ---------- Models ----------

// Advertise the model IDs used by clients to choose a provider route.
app.get("/v1/models", (req, res) => {
  res.json({
    object: "list",
    data: [
      {
        id: "gpt-4o",
        object: "model",
        created: 0,
        owned_by: "local-proxy"
      },
      {
        id: "gemini",
        object: "model",
        created: 0,
        owned_by: "local-proxy"
      }
    ]
  });
});

// ---------- Status ----------

// Initialize and check the requested provider's browser tab.
app.get("/status", async (req, res) => {
  try {
    const provider = /^gemini/i.test(String(req.query.provider || ""))
      ? "gemini"
      : "chatgpt";

    await enqueue(async () => {
      if (provider === "gemini") {
        await ensureGeminiReady();
      } else {
        await ensureBrowserReady();
      }
    });

    res.json({
      status: "ready",
      mode: "temporary",
      provider,
      queue: "enabled"
    });

  } catch (err) {
    res.status(503).json({
      status: "not ready",
      error: err.message
    });
  }
});

// ---------- Shutdown ----------

let shuttingDown = false;

// Drain queued browser work, close or disconnect Chrome, and exit the process.
async function shutdown() {
  if (shuttingDown) return;

  shuttingDown = true;

  console.log("Closing browser...");

  try {
    await requestQueue;
  } catch {}

  await closeBrowser();

  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
// ---------- Local shutdown endpoint ----------

// Accept a local shutdown request and begin graceful cleanup asynchronously.
app.post("/shutdown", (req, res) => {
  res.status(202).json({
    status: "shutting_down"
  });

  setImmediate(() => {
    shutdown().catch((err) => {
      console.error("Shutdown failed:", err);
      process.exit(1);
    });
  });
});

// ---------- Start ----------

// Bind only to loopback and prepare the ChatGPT browser session on startup.
app.listen(port, "127.0.0.1", async () => {
  console.log("-----------------------------------");
  console.log(`ChatGPT Web Proxy: http://127.0.0.1:${port}`);
  console.log("Mode: Temporary Chat");
  console.log("Request queue: enabled");
  console.log("-----------------------------------");

  try {
    await ensureBrowserReady();
    console.log("Browser initialized");
  } catch (err) {
    console.error("Browser initialization failed:", err.message);
  }
});
