const fs = require("fs");
const os = require("os");
const path = require("path");
const { connectBrowser, buildChatRequest, ApiError } = require("./browser");

const GEMINI_URL = process.env.GEMINI_URL || "https://gemini.google.com/app";

const GEMINI_SELECTORS = {
  prompt: '[data-test-id="prompt-input"][contenteditable="true"]',
  tempChatButton: '[data-test-id="temp-chat-button"]',
  legacyTempChatButton: ".temp-chat-button button",
  newChatButton: '[data-test-id="new-chat-button"]',
  response: '[data-test-id="model-response"]',
  userQuery: '[data-test-id="user-query"]',
  sendButton: '[data-test-id="send-button"]',
  stopButton: '[data-test-id="stop-button"]',
  attachmentTile: '[data-test-id="attachment-tile"]',
  fileInput: 'input[type="file"][multiple]:not([webkitdirectory])'
};

let geminiPage = null;

// Pause asynchronously between browser polling operations.
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Connect to Chrome, open Gemini when needed, and verify its prompt is available.
async function ensureGeminiReady() {
  const browser = await connectBrowser();
  const pages = await browser.pages();

  geminiPage = pages.find(page => page.url().includes("gemini.google.com")) || null;

  if (!geminiPage) {
    geminiPage = await browser.newPage();
    await geminiPage.goto(GEMINI_URL, {
      waitUntil: "domcontentloaded",
      timeout: 120000
    });
  }

  try {
    await geminiPage.waitForSelector(GEMINI_SELECTORS.prompt, {
      visible: true,
      timeout: 120000
    });
  } catch {
    throw new ApiError(
      "Gemini is not ready. Sign in to Gemini in the Chrome profile and make sure Temporary Chat is available.",
      {
        type: "server_error",
        code: "gemini_not_ready",
        status: 503
      }
    );
  }

  return geminiPage;
}

// Read the current aria-pressed state of Gemini's Temporary Chat control.
async function readTempChatState() {
  return geminiPage.evaluate(selectors => {
    const button = document.querySelector(selectors.tempChatButton) ||
      document.querySelector(selectors.legacyTempChatButton);

    return button ? button.getAttribute("aria-pressed") : null;
  }, GEMINI_SELECTORS);
}

// Start an empty Gemini conversation and ensure Temporary Chat is enabled.
async function startNewGeminiTemporaryChat() {
  const currentState = await geminiPage.evaluate(selectors => {
    const pathname = window.location.pathname;
    return {
      responses: document.querySelectorAll(selectors.response).length,
      queries: document.querySelectorAll(selectors.userQuery).length,
      hasChatId: /^\/app\/[^/]+/.test(pathname),
      hasTempButton: Boolean(
        document.querySelector(selectors.tempChatButton) ||
        document.querySelector(selectors.legacyTempChatButton)
      )
    };
  }, GEMINI_SELECTORS);

  if (currentState.responses || currentState.queries || currentState.hasChatId) {
    const newChatButton = await geminiPage.$(GEMINI_SELECTORS.newChatButton);
    if (!newChatButton) {
      throw new ApiError("Gemini new-chat button not found", {
        type: "server_error",
        code: "gemini_new_chat_button_not_found",
        status: 502
      });
    }

    await newChatButton.click();
    await geminiPage.waitForFunction(selectors => {
      const hasTempButton = document.querySelector(selectors.tempChatButton) ||
        document.querySelector(selectors.legacyTempChatButton);
      return hasTempButton &&
        document.querySelectorAll(selectors.response).length === 0 &&
        document.querySelectorAll(selectors.userQuery).length === 0;
    }, { timeout: 30000 }, GEMINI_SELECTORS);
  }

  let pressed = await readTempChatState();
  if (pressed !== "true") {
    const tempButton = await geminiPage.$(
      `${GEMINI_SELECTORS.tempChatButton}, ${GEMINI_SELECTORS.legacyTempChatButton}`
    );

    if (!tempButton) {
      throw new ApiError(
        "Gemini Temporary Chat is unavailable. Sign in or check whether the feature is available for this account.",
        {
          type: "server_error",
          code: "gemini_temporary_chat_unavailable",
          status: 503
        }
      );
    }

    await tempButton.click();

    try {
      await geminiPage.waitForFunction(selectors => {
        const button = document.querySelector(selectors.tempChatButton) ||
          document.querySelector(selectors.legacyTempChatButton);
        return button?.getAttribute("aria-pressed") === "true";
      }, { timeout: 20000 }, GEMINI_SELECTORS);
    } catch {
      throw new ApiError("Could not enable Gemini Temporary Chat", {
        type: "server_error",
        code: "gemini_temporary_chat_activation_failed",
        status: 503
      });
    }

    pressed = await readTempChatState();
  }

  const remainingResponses = await geminiPage.$$eval(
    GEMINI_SELECTORS.response,
    responses => responses.length
  );

  if (pressed !== "true" || remainingResponses !== 0) {
    throw new ApiError("Gemini Temporary Chat could not be verified as empty and enabled", {
      type: "server_error",
      code: "gemini_temporary_chat_not_verified",
      status: 502
    });
  }

  console.log("Gemini Temporary Chat is enabled and empty.");
}

// Decode supported image data URLs, attach them, and wait for uploads to finish.
async function uploadGeminiImages(imageDataUrls) {
  if (!imageDataUrls || imageDataUrls.length === 0) return;

  const extensions = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
    "image/bmp": "bmp",
    "image/avif": "avif"
  };
  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "gemini-proxy-"));

  try {
    const filePaths = imageDataUrls.map((dataUrl, index) => {
      const match = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]*)$/i.exec(dataUrl);
      const extension = match && extensions[match[1].toLowerCase()];

      if (!match || !extension) {
        throw new ApiError("Gemini image format is not supported", {
          type: "invalid_request_error",
          code: "unsupported_image_format",
          status: 400
        });
      }

      const filePath = path.join(tempDir, `image-${index + 1}.${extension}`);
      const imageBuffer = Buffer.from(match[2], "base64");
      if (!imageBuffer.length) {
        throw new ApiError("Gemini image data is empty or invalid", {
          type: "invalid_request_error",
          code: "invalid_image_data",
          status: 400
        });
      }

      fs.writeFileSync(filePath, imageBuffer);
      return filePath;
    });

    const fileInput = await geminiPage.$(GEMINI_SELECTORS.fileInput);
    if (!fileInput) {
      throw new ApiError("Gemini image upload input not found", {
        type: "server_error",
        code: "gemini_upload_input_not_found",
        status: 502
      });
    }

    await fileInput.uploadFile(...filePaths);
    await geminiPage.waitForFunction(({ selectors, expectedCount }) => {
      const tiles = document.querySelectorAll(selectors.attachmentTile).length;
      const progressBars = Array.from(document.querySelectorAll('[role="progressbar"]'))
        .filter(element => {
          const rect = element.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        });
      return tiles >= expectedCount && progressBars.length === 0;
    }, { timeout: 60000 }, {
      selectors: GEMINI_SELECTORS,
      expectedCount: imageDataUrls.length
    });
  } finally {
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  }
}

// Enter the complete prompt into Gemini and verify the composer text.
async function fillGeminiPrompt(text) {
  const selector = GEMINI_SELECTORS.prompt;
  const expectedText = String(text);

  await geminiPage.waitForSelector(selector, { visible: true, timeout: 30000 });
  await geminiPage.click(selector);
  await geminiPage.keyboard.down("Control");
  try {
    await geminiPage.keyboard.press("A");
  } finally {
    await geminiPage.keyboard.up("Control");
  }
  await geminiPage.keyboard.press("Backspace");

  const client = await geminiPage.createCDPSession();
  try {
    await client.send("Input.insertText", { text: expectedText });
  } finally {
    await client.detach();
  }

  const actualText = await geminiPage.$eval(selector, element => element.innerText);
  if (actualText !== expectedText) {
    throw new ApiError("Gemini prompt input did not match the requested text", {
      type: "server_error",
      code: "gemini_prompt_verification_failed",
      status: 502
    });
  }
}

// Wait for Gemini's send control to become enabled, then submit the prompt.
async function clickGeminiSend() {
  const selector = GEMINI_SELECTORS.sendButton;
  await geminiPage.waitForFunction(sendSelector => {
    const button = document.querySelector(sendSelector);
    return button && !button.disabled && button.getAttribute("aria-disabled") !== "true";
  }, { timeout: 30000 }, selector);

  const sendButton = await geminiPage.$(selector);
  if (!sendButton) {
    throw new ApiError("Gemini Send button not found", {
      type: "server_error",
      code: "gemini_send_button_not_found",
      status: 502
    });
  }

  await sendButton.click();
}

// Extract the latest Gemini response while preserving lists and code fences.
async function extractGeminiReply() {
  return geminiPage.evaluate(selectors => {
    const responses = Array.from(document.querySelectorAll(selectors.response));
    const latestResponse = responses[responses.length - 1];
    const source = latestResponse?.querySelector("[data-model-response-turn-id]");
    if (!source) return "";

    const clone = source.cloneNode(true);
    clone.querySelectorAll('[data-hide-from-message-actions], button, span[aria-hidden]')
      .forEach(element => element.remove());

    clone.querySelectorAll('[data-testid="code-block"]').forEach(block => {
      const code = block.querySelector('code[data-testid="code-content"]');
      if (!code) return;

      const language = block.querySelector("span")?.textContent?.trim() || "";
      const pre = document.createElement("pre");
      pre.textContent = `\`\`\`${language}\n${code.innerText}\n\`\`\``;
      block.replaceWith(pre);
    });

    clone.querySelectorAll("li").forEach(item => {
      const siblings = Array.from(item.parentElement.children)
        .filter(child => child.tagName === "LI");
      const itemIndex = siblings.indexOf(item);
      const marker = item.parentElement.tagName === "OL"
        ? `${itemIndex + 1}. `
        : "- ";
      item.insertBefore(document.createTextNode(marker), item.firstChild);
    });

    const container = document.createElement("div");
    container.style.cssText = "position:fixed;left:-100000px;top:0;";
    container.appendChild(clone);
    document.body.appendChild(container);
    const text = clone.innerText || clone.textContent || "";
    container.remove();
    return text.trim();
  }, GEMINI_SELECTORS);
}

// Wait until Gemini marks a response complete and its text remains stable.
async function waitForGeminiReply() {
  await geminiPage.waitForFunction(selectors => {
    const responses = Array.from(document.querySelectorAll(selectors.response));
    const latestResponse = responses[responses.length - 1];
    return latestResponse?.getAttribute("data-turn-status") === "settled" &&
      !document.querySelector(selectors.stopButton);
  }, { timeout: 600000, polling: 300 }, GEMINI_SELECTORS);

  const stableForMs = 1800;
  const deadline = Date.now() + 15000;
  let lastReply = null;
  let stableSince = Date.now();

  while (Date.now() < deadline) {
    const reply = await extractGeminiReply();
    if (reply !== lastReply) {
      lastReply = reply;
      stableSince = Date.now();
    } else if (Date.now() - stableSince >= stableForMs) {
      return reply;
    }
    await sleep(300);
  }

  return lastReply || "";
}

// Run a complete Gemini Temporary Chat request and return its final reply.
async function sendGeminiMessage(messages) {
  const request = buildChatRequest(messages);
  geminiPage = await ensureGeminiReady();
  await geminiPage.bringToFront();
  await startNewGeminiTemporaryChat();
  await uploadGeminiImages(request.imageDataUrls);
  await fillGeminiPrompt(request.fullMessage);
  await clickGeminiSend();

  const reply = (await waitForGeminiReply()).trim();
  if (!reply) {
    throw new ApiError("Gemini returned an empty response", {
      type: "server_error",
      code: "gemini_invalid_reply",
      status: 502
    });
  }

  if (/^\/app\/[^/]+/.test(new URL(geminiPage.url()).pathname)) {
    console.warn("Gemini response appears to be in a regular chat, not a Temporary Chat.");
  }

  return reply;
}

module.exports = {
  ensureGeminiReady,
  sendGeminiMessage
};