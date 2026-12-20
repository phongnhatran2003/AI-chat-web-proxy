const fs = require("fs");
const path = require("path");
const EventEmitter = require("events");
const puppeteer = require("puppeteer");
const { spawn } = require("child_process");
const { countTokens } = require("gpt-tokenizer");

// ---------- Configuration ----------
const COOKIES_PATH = process.env.COOKIES_PATH || "./cookies.json";
const CHAT_URL = process.env.CHAT_URL || "https://chatgpt.com/";
const PROJECT_LINK = process.env.PROJECT_LINK || "/g/g-p-6879204074488191b4d06d1b76b5696f-game/project";
const HEADLESS = String(process.env.HEADLESS || "false").toLowerCase() === "true";
const SLOW_MO = Number(process.env.SLOW_MO || 0);

// ---------- Chrome Auto Start ----------

const CHROME_PATH =
  process.env.CHROME_PATH ||
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

const CHROME_PROFILE =
  process.env.CHROME_PROFILE ||
  path.join(process.env.LOCALAPPDATA, "KoharuChromeProfile");

const CHROME_DEBUG_URL = "http://127.0.0.1:9222";

const CHROME_START_TIMEOUT = 60000;

// Keep site selectors centralized so UI changes can be handled in one place.
const SELECTORS = {
  textarea: '[contenteditable="true"][role="textbox"][data-composer-markdown]',
  assistantCandidates: [
    'div[data-message-author-role="assistant"] .markdown',
    'div[data-message-author-role="assistant"]',
    'div.markdown',
  ],
};

let browser, page;
let browserConnected = false;
let chromeStartedByProxy = false;
let chromeProcessPid = null;
// ---------- Temporary Chat Usage Monitor ----------

// Usage thresholds are recorded for monitoring; automatic rollover is not implemented.
const SESSION_LIMITS = {
  softTokens: 36000,
  hardTokens: 40000,
  softChars: 144000,
  hardChars: 160000
};

// These counters track usage only for the current process lifetime.
const sessionUsage = {
  requestCount: 0,

  promptTokens: 0,
  replyTokens: 0,

  promptChars: 0,
  replyChars: 0,

  startedAt: Date.now(),
  warningIssued: false
};

// Add prompt token and character counts to the current session totals.
function recordPromptUsage(text) {
  const content = String(text || "");

  const tokens = countTokens(content);
  const chars = content.length;

  sessionUsage.promptTokens += tokens;
  sessionUsage.promptChars += chars;

  console.log("[SESSION PROMPT USAGE]", {
    request: sessionUsage.requestCount + 1,
    tokens,
    chars
  });
}

// Add reply usage to the session totals and log the updated summary.
function recordReplyUsage(text) {
  const content = String(text || "");

  const tokens = countTokens(content);
  const chars = content.length;

  sessionUsage.replyTokens += tokens;
  sessionUsage.replyChars += chars;
  sessionUsage.requestCount++;

  logSessionUsage();
}

// Log aggregate token and character counts for this process.
function logSessionUsage() {
  const totalTokens =
    sessionUsage.promptTokens +
    sessionUsage.replyTokens;

  const totalChars =
    sessionUsage.promptChars +
    sessionUsage.replyChars;

  const usage = {
    requests: sessionUsage.requestCount,

    promptTokens: sessionUsage.promptTokens,
    replyTokens: sessionUsage.replyTokens,
    totalTokens,

    promptChars: sessionUsage.promptChars,
    replyChars: sessionUsage.replyChars,
    totalChars,

    tokenSoftLimit: SESSION_LIMITS.softTokens,
    charSoftLimit: SESSION_LIMITS.softChars
  };

  console.log("[SESSION TOTAL USAGE]", usage);

  const tokenWarning =
    totalTokens >= SESSION_LIMITS.softTokens;

  const charWarning =
    totalChars >= SESSION_LIMITS.softChars;

  if (
    (tokenWarning || charWarning) &&
    !sessionUsage.warningIssued
  ) {
    sessionUsage.warningIssued = true;

    console.warn(
      "⚠️ SESSION ROLLOVER THRESHOLD REACHED. " +
      "Automatic rollover is not enabled yet."
    );
  }

  if (
    totalTokens >= SESSION_LIMITS.hardTokens ||
    totalChars >= SESSION_LIMITS.hardChars
  ) {
    console.error(
      "⛔ SESSION HARD LIMIT REACHED. " +
      "Do not continue testing this session."
    );
  }
}

// ---------- Error types ----------
// Represent an API error with the HTTP status and OpenAI-style error metadata.
class ApiError extends Error {
  constructor(message, { type = "server_error", code = null, status = 500, param = null, details = null } = {}) {
    super(message);
    this.name = "ApiError";
    this.type = type;
    this.code = code;
    this.status = status;
    this.param = param;
    this.details = details;
  }
}

// ---------- Utilities ----------
// Pause asynchronously for the specified number of milliseconds.
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Read optional cookies from disk, returning an empty list if unavailable.
function readCookiesSafe() {
  try {
    return JSON.parse(fs.readFileSync(COOKIES_PATH, "utf-8"));
  } catch {
    console.warn("⚠️ cookies.json was not found or could not be parsed; skipping cookie setup");
    return [];
  }
}

// Retry an asynchronous operation and fail after the configured number of attempts.
async function retryUntilSuccess(fn, { retries = 5, delay = 300, label = "operation" } = {}) {
  for (let i = 0; i < retries; i++) {
    try {
      return await fn();
    } catch (error) {
      console.warn(`⚠️ [${label}] attempt ${i + 1} failed: ${error.message}`);
      if (i === retries - 1) {
        throw new Error(`❌ [${label}] failed after ${retries} attempts: ${error.message}`);
      }
      await sleep(delay);
    }
  }
}

// Wait for a visible element matching the selector and click it.
async function clickElement(selector) {
  await page.waitForSelector(selector, { visible: true });
  const element = await page.$(selector);
  if (!element) {
    throw new ApiError(`Element not found: ${selector}`, { type: "server_error", code: "selector_not_found", status: 500, param: selector });
  }
  await element.click();
  console.log(`✅ Clicked: ${selector}`);
}

// Check whether Chrome exposes a usable local DevTools endpoint.
// Return true only when the endpoint responds with a browser WebSocket URL.
async function isChromeDebuggingReady() {
  try {
    const response = await fetch(
      `${CHROME_DEBUG_URL}/json/version`,
      { signal: AbortSignal.timeout(2000) }
    );

    if (!response.ok) return false;

    const data = await response.json();

    return Boolean(data.webSocketDebuggerUrl);
  } catch {
    return false;
  }
}


// Start the configured Chrome profile when no debugging endpoint is available.
async function ensureChromeStarted() {
  if (await isChromeDebuggingReady()) {
    console.log("Chrome Debugging is already available");
    return;
  }

  console.log("Chrome Debugging not found");
  console.log("Starting Chrome automatically...");

  if (!fs.existsSync(CHROME_PATH)) {
    throw new Error(`Chrome executable not found: ${CHROME_PATH}`);
  }

  const args = [
    "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=9222",
    `--user-data-dir=${CHROME_PROFILE}`,
    "--no-first-run",
    "--no-default-browser-check",
    CHAT_URL
  ];

  const chromeProcess = spawn(CHROME_PATH, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: false
  });

  chromeProcess.on("error", (err) => {
    console.error("Chrome launch error:", err.message);
  });

  chromeProcessPid = chromeProcess.pid;
  chromeStartedByProxy = true;
  chromeProcess.unref();

  console.log("Chrome process started");
  console.log("Waiting for Chrome Debugging...");

  const startTime = Date.now();

  while (Date.now() - startTime < CHROME_START_TIMEOUT) {
    if (await isChromeDebuggingReady()) {
      console.log("Chrome Debugging is ready");
      return;
    }

    await sleep(1000);
  }

  throw new Error(
    "Chrome startup timeout. Debugging port 9222 did not become available."
  );
}

// ---------- Shared browser connection ----------

// Connect Puppeteer to Chrome, starting the browser first if necessary.
async function connectBrowser() {
  if (browser && browserConnected) return browser;

  await ensureChromeStarted();

  try {
    console.log("Connecting to Chrome...");

    browser = await puppeteer.connect({
      browserURL: CHROME_DEBUG_URL,
      defaultViewport: null,
    });

  } catch (err) {
    throw new ApiError(
      `Cannot connect to Chrome: ${err.message}`,
      {
        type: "server_error",
        code: "chrome_connection_failed",
        status: 500,
      }
    );
  }

  browserConnected = true;

  browser.on("disconnected", () => {
    browserConnected = false;
    browser = null;
    page = null;

    console.log("Chrome connection disconnected");
  });

  return browser;
}

// ---------- Browser initialization ----------

// Locate or open ChatGPT, wait for its composer, and enable Temporary Chat.
async function initBrowser() {
  await connectBrowser();

  const pages = await browser.pages();

  // Reuse an existing ChatGPT tab when possible.
  page = pages.find(p => {
    return p.url().includes("chatgpt.com");
  });

  // Open a ChatGPT tab if Chrome does not already have one.
  if (!page) {
    page = await browser.newPage();

    await page.goto(CHAT_URL, {
      waitUntil: "domcontentloaded",
      timeout: 120000,
    });
  }

  // Wait until the ChatGPT message composer is available.
  await page.waitForSelector(SELECTORS.textarea, {
    visible: true,
    timeout: 120000,
  });

  console.log("Connected to Chrome");
  console.log("ChatGPT page is ready");

  // Enable Temporary Chat before accepting requests.
  console.log("Activating Temporary Chat...");

  await enterTemporaryChat();

  console.log("Temporary Chat is ready");
}


// ---------- Browser readiness ----------
// Restore the ChatGPT tab or browser connection when either is unavailable.
async function ensureBrowserReady() {
  if (!browser || !browserConnected) {
    console.log("Connecting to existing Chrome...");
    await initBrowser();
    return;
  }

  if (!page || page.isClosed()) {
    const pages = await browser.pages();

    page = pages.find(p => {
      return p.url().includes("chatgpt.com");
    });

    if (!page) {
      page = await browser.newPage();

      await page.goto(CHAT_URL, {
        waitUntil: "domcontentloaded",
        timeout: 120000,
      });
    }

    await page.waitForSelector(SELECTORS.textarea, {
      visible: true,
      timeout: 120000,
    });
  }
}

// ---------- Input and navigation ----------
// Open the configured ChatGPT project in the active tab.
async function clickNewProjectChat() {
  const newChatSelector = `a[href="${PROJECT_LINK}"]`;
  await page.waitForSelector(newChatSelector, { timeout: 30_000 });
  const el = await page.$(newChatSelector);
  if (!el) {
    throw new ApiError("Project chat link not found", { type: "server_error", code: "project_link_missing", status: 500, param: PROJECT_LINK });
  }
  await el.click();
  console.log("✅ Opened the configured ChatGPT project");
}

// Scroll the ChatGPT composer into view and focus it.
async function focusPromptArea() {
  const selector = SELECTORS.textarea;
  await page.waitForSelector(selector, { visible: true, timeout: 30000 });
  await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    el && el.scrollIntoView({ block: 'center' });
  }, selector);
  await page.focus(selector);
}


// Replace the composer contents with text and verify the resulting value.
async function typeIntoPrompt(text) {
  const selector = SELECTORS.textarea;
  const expectedText = String(text);

  await page.waitForSelector(selector, {
    visible: true,
    timeout: 30000
  });

  // Focus the message composer.
  await page.click(selector);

  // Clear any existing composer contents.
  await page.keyboard.down("Control");
  try {
    await page.keyboard.press("A");
  } finally {
    await page.keyboard.up("Control");
  }

  await page.keyboard.press("Backspace");

  // Insert the prompt through the Chrome DevTools Protocol.
  const client = await page.createCDPSession();

  try {
    await client.send("Input.insertText", {
      text: expectedText
    });
  } finally {
    await client.detach();
  }


  // Reconstruct the composer text from its ProseMirror paragraphs.
  const actualData = await page.$eval(selector, el => {
    const paragraphs = Array.from(el.children);

    return {
      text: paragraphs.map(paragraph => {
        if (paragraph.hasAttribute("data-empty-paragraph")) {
          return "";
        }

        return paragraph.textContent;
      }).join("\n"),
      innerHTML: el.innerHTML
    };
  });

  const actualText = actualData.text;

  console.log("[RECONSTRUCTED TEXT]", JSON.stringify(actualText));
  console.log("[DOM INNER HTML]", actualData.innerHTML);

  console.log("[EXPECTED TEXT]", JSON.stringify(expectedText));
console.log("[ACTUAL TEXT]", JSON.stringify(actualText));

let diffIndex = 0;

while (
  diffIndex < expectedText.length &&
  diffIndex < actualText.length &&
  expectedText[diffIndex] === actualText[diffIndex]
) {
  diffIndex++;
}

console.log("[FIRST DIFFERENCE]", diffIndex);
console.log(
  "[EXPECTED AROUND DIFF]",
  JSON.stringify(expectedText.slice(Math.max(0, diffIndex - 30), diffIndex + 60))
);
console.log(
  "[ACTUAL AROUND DIFF]",
  JSON.stringify(actualText.slice(Math.max(0, diffIndex - 30), diffIndex + 60))
);

  console.log(
    `[INPUT DEBUG] expected=${expectedText.length}, ` +
    `actual=${actualText.length}, ` +
    `match=${actualText === expectedText}`
  );

  if (actualText !== expectedText) {
    throw new Error(
      `Prompt input mismatch: expected ${expectedText.length} characters, ` +
      `got ${actualText.length}`
    );
  }

  // Wait for the Send button to appear.
  const sendSelector = 'button[aria-label="Send"]';

  await page.waitForSelector(sendSelector, {
    visible: true,
    timeout: 15000
  });

  // Wait until the Send button is enabled after text entry.
  await page.waitForFunction(
    selector => {
      const button = document.querySelector(selector);
      return button && !button.disabled;
    },
    { timeout: 15000 },
    sendSelector
  );

  const sendButton = await page.$(sendSelector);

  if (!sendButton) {
    throw new Error("ChatGPT Send button not found");
  }

  const isDisabled = await sendButton.evaluate(
    button => button.disabled
  );

  if (isDisabled) {
    throw new Error("ChatGPT Send button became disabled before click");
  }

  // Submit only after the composer contents have been verified.
  await sendButton.click();

  console.log("Prompt submitted successfully.");
}

// Retry navigation and composer setup until they succeed or exhaust their attempts.
async function newAndInputFocus(maxRetries = 3, delay = 2000, mode = 'temporary') {
  for (let attempts = 0; attempts < maxRetries; attempts++) {
    try {
      if(mode != 'temporary')      await clickNewProjectChat();
      else await  
      await focusPromptArea();    await enterTemporaryChat()
      return; 
    } catch (err) {
      console.warn(`Failed to enter project chat; retry ${attempts + 1}/${maxRetries}:`, err?.message || err);
      if (attempts === maxRetries - 1) throw new ApiError("Failed to enter project chat", { type: "server_error", code: "enter_project_failed", status: 502, details: String(err?.message || err) });
      await sleep(delay);
    }
  }
}

// ---------- Legacy response-completion approach (inactive) ----------
// async function waitForResponseComplete({ timeoutMs = 60000, idleMs = 1200 } = {}) {
//   let isStreamDone = false;
//   const startTime = Date.now();

//   // Listen for the end of the streamed response.
//   page.on('response', async (response) => {
//     if (response.url() === 'https://chatgpt.com/backend-api/f/conversation' && response.status() === 200) {
//       const text = await response.text();
      
//       // Split server-sent events, which are generally separated by blank lines.
//       const events = text.split('\n\n');

//       for (let event of events) {
//         const trimmedEvent = event.trim();
        
//         // Check for the terminal [DONE] marker.
//         if (trimmedEvent === "data: [DONE]" || trimmedEvent === "[DONE]") {
//           console.log('🔚 Stream ended after receiving [DONE].');
//           isStreamDone = true;
//           return; // End the streamed response.
//         }

//         // Parse other events containing incremental response data.
//         if (trimmedEvent.startsWith('data:')) {
//           const dataString = trimmedEvent.slice(5).trim(); // Extract the event data.
//           const data = JSON.parse(dataString); // Parse the JSON payload.
//           console.log('📝 Response event:', data);
//         }
//       }
//     }
//   });

//   // Wait until the streamed response completes.
//   while (!isStreamDone) {
//     if (Date.now() - startTime > timeoutMs) {
//       throw new ApiError("Timed out waiting for stream response", {
//         type: "timeout",
//         status: 408,
//       });
//     }

//     // Stop waiting if the response has been idle for too long.
//     if (Date.now() - startTime > idleMs) {
//       console.log('⏰ Response idle timeout reached.');
//       break;
//     }

//     await sleep(300); // Limit the polling frequency.
//   }

//   // Report a timeout if no completion marker was received.
//   if (!isStreamDone) {
//     throw new ApiError("Stream did not finish in time", {
//       type: "timeout",
//       status: 408,
//     });
//   }

//   console.log('✅ Streamed response completed.');
// }




// Wait for a newly created assistant response to finish and remain stable.
async function waitForNewAssistantReply(
  previousIds,
  {
    startTimeoutMs = 120000,
    totalTimeoutMs = 600000,
    stableMs = 4000,
    noStopFallbackMs = 10000
  } = {}
) {
  const startedAt = Date.now();

  let sawStopButton = false;
  let firstTextAt = 0;
  let lastText = "";
  let lastChangeAt = 0;

  while (Date.now() - startedAt < totalTimeoutMs) {
    const state = await page.evaluate((baselineIds) => {
      const nodes = Array.from(
        document.querySelectorAll('[data-response-body]')
      );

      // Select a response node whose ID was not present before this request.
      const newNodes = nodes.filter(node => {
        const id = node.getAttribute('data-response-body');
        return id && !baselineIds.includes(id);
      });

      const node = newNodes.length
        ? newNodes[newNodes.length - 1]
        : null;

      const stopButton = document.querySelector(
        '[aria-label="Stop generating"], ' +
        '[aria-label="停止流式传输"], ' +
        '[data-testid="stop-button"]'
      );

      return {
        count: nodes.length,
        newCount: newNodes.length,
        id: node
          ? node.getAttribute('data-response-body')
          : null,
        text: node ? node.innerText.trim() : "",
        generating: Boolean(stopButton)
      };
    }, previousIds);

    if (state.generating) {
      sawStopButton = true;
    }

    if (state.id && state.text) {
      const now = Date.now();

      if (!firstTextAt) {
        firstTextAt = now;
        lastChangeAt = now;
        lastText = state.text;
      }

      if (state.text !== lastText) {
        lastText = state.text;
        lastChangeAt = now;
      }

      const stableDuration = now - lastChangeAt;
      const totalTextDuration = now - firstTextAt;

      const generationFinished =
        !state.generating &&
        (
          sawStopButton ||
          totalTextDuration >= noStopFallbackMs
        );

      if (
        generationFinished &&
        stableDuration >= stableMs
      ) {
        console.log(
          `Response completed: ${state.text.length} characters`
        );

        return state.text;
      }
    }

    await sleep(500);
  }

  if (!firstTextAt) {
    throw new ApiError(
      "Timed out waiting for a new assistant response",
      {
        type: "timeout",
        code: "response_start_timeout",
        status: 504
      }
    );
  }

  throw new ApiError(
    "Timed out waiting for assistant response completion",
    {
      type: "timeout",
      code: "response_timeout",
      status: 504
    }
  );
}






// Legacy network-interception implementation; retained only as historical reference.
// async function waitForResponseComplete({ idleMs = 1200, timeoutMs = 60000 } = {}) {
//   const startTime = Date.now();
//   let finalResponse = '';  // Accumulated assistant response text.
//   let responseReceived = false; // Whether a complete response was detected.
//   let lastActivityTime = Date.now(); // Timestamp of the latest response activity.
//   let doneReceived = false; // Whether the [DONE] marker was observed.
  
//   // Intercept HTTP requests.
//   await page.setRequestInterception(true);
  
//   page.on('response', async (response) => {
//     try {
//       // Ignore responses that are not successful provider streams.
//       if (!response.url().includes("chatgpt.com") || response.status() !== 200) {
//         return;
//       }
      
//       // Read and split the response event stream.
//       const text = await response.text();  // Read the event payload.
//       const events = text.split('\n\n');  // Events are generally separated by blank lines.
      
//       for (let event of events) {
//         if (event.trim()) {
//           lastActivityTime = Date.now(); // Record the latest activity time.
          
//           // Check for the [DONE] event first.
//           const trimmedEvent = event.trim();
//           if (trimmedEvent === "data: [DONE]" || trimmedEvent === "[DONE]") {
//             console.log('🔚 Stream ended after receiving [DONE].');
//             doneReceived = true;
//             responseReceived = true;
//             return true;  // Signal that the response is complete.
//           }
          
//           // Parse the current event payload.
//           const jsonData = parseEventData(event);
//           if (jsonData) {
//             if (jsonData.choices && jsonData.choices.length > 0) {
//               const content = jsonData.choices[0].delta?.content || jsonData.choices[0].message?.content;
//               if (content) {
//                 finalResponse += content;  // Append the newly generated text.
//                 console.log('📝 Received response fragment:', content.substring(0, 50) + (content.length > 50 ? '...' : ''));
//               }
//             }
//             // Check whether the provider marked the response as complete.
//             if (jsonData.finish_reason === 'stop' || 
//                 (jsonData.choices && jsonData.choices[0] && jsonData.choices[0].finish_reason === 'stop')) {
//               responseReceived = true;
//               console.log('🟢 Full reply received (finish_reason=stop).');
//               return true;  // Signal that the response is complete.
//             }
//           }
//         }
//       }
//     } catch (err) {
//       console.error("Failed to parse response event:", err);
//     }
//   });
  
//   // Wait for the response to complete.
//   while (Date.now() - startTime < timeoutMs) {
//     if (responseReceived) {
//       console.log('✅ Response complete; returning text of length:', finalResponse.length);
//       return finalResponse;  // Return the complete reply.
//     }
    
//     // Stop waiting if the response has been idle for too long.
//     if (Date.now() - lastActivityTime > idleMs) {
//       console.log('⏰ Response idle timeout reached.');
//       responseReceived = true;
//       break;
//     }
    
//     await sleep(300); // Limit the polling frequency.
//   }
  
//   // Return partial text if the provider sent content without a completion marker.
//   if (finalResponse.length > 0) {
//     console.log('⚠️ Returning partial text after the wait timed out.');
//     return finalResponse;
//   }
  
//   // Report a timeout if no response text was received.
//   throw new ApiError("Timed out waiting for stable response", {
//     type: "timeout",
//     status: 408,
//   });
// }

// // Parse a single server-sent event into JSON when possible.
// function parseEventData(event) {
//   try {
//     const trimmedEvent = event.trim();
    
//     // The caller handles the [DONE] marker; this function parses JSON events.
    
//     // Event payloads generally begin with a data: prefix.
//     const match = trimmedEvent.match(/^data:\s*(.+)$/);
//     if (match && match[1]) {
//       const dataString = match[1].trim();
      
//       // Defensively ignore a [DONE] marker if it reaches this parser.
//       if (dataString === "[DONE]") {
//         return null;
//       }
      
//       // Parse a non-empty event payload as JSON.
//       if (dataString) {
//         try {
//           const parsed = JSON.parse(dataString);
//           return parsed;
//         } catch (e) {
//           // Ignore malformed event JSON without producing noisy logs.
//           // console.warn("Skipping invalid event JSON:", dataString);
//           return null;  // Skip events that cannot be parsed.
//         }
//       }
//     }
//   } catch (error) {
//     console.error("Failed to parse event data:", error);
//   }
//   return null;
// }




// ---------- Temporary Chat ----------

// Enable Temporary Chat in the active ChatGPT tab and verify its URL state.
async function enterTemporaryChat() {
  // Wait for the ChatGPT composer to become available.
  await page.waitForSelector(SELECTORS.textarea, {
    visible: true,
    timeout: 30000
  });

  // Use the URL as the source of truth for Temporary Chat state.
  const isTemporaryUrl = () => {
    try {
      return new URL(page.url()).searchParams.get("temporary-chat") === "true";
    } catch {
      return false;
    }
  };

  // Reuse the current conversation if it is already temporary.
  if (isTemporaryUrl()) {
    console.log("Temporary Chat confirmed by URL.");
    return true;
  }

  // Find a button that enables Temporary Chat.
  const toggleSelectors = [
    'button[aria-label="Temporary chat"]',
    'button[aria-label="Turn on temporary chat"]'
  ];

  let toggle = null;

  for (const selector of toggleSelectors) {
    toggle = await page.$(selector);
    if (toggle) break;
  }

  if (!toggle) {
    throw new ApiError(
      "Temporary Chat toggle not found and URL does not confirm temporary mode.",
      {
        type: "server_error",
        code: "temporary_chat_toggle_not_found",
        status: 500
      }
    );
  }

  await toggle.click();

  // Wait until the URL confirms Temporary Chat is active.
  await page.waitForFunction(() => {
    return new URL(location.href)
      .searchParams.get("temporary-chat") === "true";
  }, {
    timeout: 15000
  });

  console.log("Temporary Chat activated and confirmed by URL.");

  return true;
}

// Delete the current temporary conversation, treating UI errors as non-fatal.
async function deleteTemporaryChat() {
  try {
    const menuBtnSel = '#conversation-header-actions [id="conversation-options-button"]';
    await page.waitForSelector(menuBtnSel, { visible: true, timeout: 10000 });
    await page.click(menuBtnSel);
    await clickElement('[data-testid="delete-chat-menu-item"]');
    await clickElement('[data-testid="delete-conversation-confirm-button"] > div');
    console.log("🗑️ Temporary Chat deleted.");
  } catch (err) {
    console.warn("⚠️ Could not delete Temporary Chat (non-fatal):", err?.message || err);
  }
}
// ---------- Streaming response helper ----------
/**
 * Observe the latest assistant output and emit response events.
 * @param {object} options Request messages and the ChatGPT conversation mode.
 * @returns {Promise<EventEmitter>} Emits snapshot, delta, done, or error events.
 */
async function startStream({ messages = [], mode = 'project' } = {}) {
  await ensureBrowserReady();
  if (mode === 'temporary') await enterTemporaryChat();
  else await newAndInputFocus();

  // Fixed template literals here
  const fullMessage = messages.map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`).join("\n");

  const emitter = new EventEmitter();

  // Forward full-text snapshots from the page to Node.js.
  await page.exposeFunction("__pushFullTextToNode", (fullText) => emitter.emit("snapshot", fullText));

  // Watch the DOM for changes to the latest assistant response.
  await page.evaluate(({ SELECTORS }) => {
    if (window.__STREAM_OBSERVER__) { try { window.__STREAM_OBSERVER__.disconnect?.(); } catch {} window.__STREAM_OBSERVER__ = null; }
    if (window.__STREAM_TIMER__) { clearInterval(window.__STREAM_TIMER__); window.__STREAM_TIMER__ = null; }

    // Find the latest response node matching the known ChatGPT selectors.
    function pickAssistantNode() {
      for (const sel of SELECTORS.assistantCandidates) {
        const list = Array.from(document.querySelectorAll(sel));
        if (list.length) return list[list.length - 1];
      }
      return null;
    }

    let lastText = "";
    const poll = () => {
      const node = pickAssistantNode();
      if (!node) return;
      const text = node.innerText || node.textContent || "";
      if (text && text !== lastText) { lastText = text; window.__pushFullTextToNode(text); }
    };

    window.__STREAM_TIMER__ = setInterval(poll, 120);
    const observer = new MutationObserver(() => poll());
    const root = document.body || document.documentElement;
    if (root) observer.observe(root, { childList: true, subtree: true, characterData: true });
    window.__STREAM_OBSERVER__ = observer;
  }, { SELECTORS });

  await typeIntoPrompt(fullMessage);

  // Record prompt usage after successful submission.

  // Convert full snapshots into incremental text events in Node.js.
  let lastLen = 0; let idleTimer = null; const IDLE_MS = 1200;
  const onSnapshot = (full) => {
    try {
      const current = full ?? ""; const delta = current.slice(lastLen);
      if (delta) { emitter.emit("delta", delta); lastLen = current.length; }
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => emitter.emit("done"), IDLE_MS);
    } catch (e) { emitter.emit("error", e); }
  };

  const onConsole = (msg) => {
    const text = typeof msg.text === 'function' ? msg.text() : '';
    if (text && text.startsWith('[STREAM]')) onSnapshot(text.slice(8));
  };

  page.on("console", onConsole);
  emitter.on("snapshot", onSnapshot);

  const cleanup = () => { page.off("console", onConsole); emitter.removeAllListeners(); };
  emitter.once("done", cleanup); emitter.once("error", cleanup);

  return emitter;
}

// ---------- Non-streaming request helpers ----------

// Extract text-only content from a system or developer message.
function getTextContent(content) {
  if (typeof content === "string") return content;

  if (Array.isArray(content)) {
    const parts = [];

    for (const part of content) {
      if (!part || part.type !== "text") {
        throw new ApiError("Unsupported content in instructions", {
          type: "invalid_request_error",
          code: "unsupported_content_type",
          status: 400
        });
      }

      parts.push(part.text || "");
    }

    return parts.join("\n");
  }

  throw new ApiError("Invalid message content", {
    type: "invalid_request_error",
    code: "invalid_message_content",
    status: 400
  });
}

// Create a fresh ChatGPT conversation and verify Temporary Chat is enabled and empty.
async function startNewTemporaryChat() {
  await page.waitForSelector(SELECTORS.textarea, {
    visible: true,
    timeout: 30000
  });

  // Find a visible and enabled New chat button.
  const buttons = await page.$$("button");
  let newChatButton = null;

  for (const button of buttons) {
    const info = await button.evaluate(el => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);

      return {
        text: (el.innerText || "").trim(),
        visible:
          rect.width > 0 &&
          rect.height > 0 &&
          style.visibility !== "hidden" &&
          style.display !== "none",
        disabled: el.disabled
      };
    });

    if (
      info.text === "New chat" &&
      info.visible &&
      !info.disabled
    ) {
      newChatButton = button;
      break;
    }
  }

  if (!newChatButton) {
    throw new ApiError("Visible New chat button not found", {
      type: "server_error",
      code: "new_chat_button_not_found",
      status: 502
    });
  }

  // Start a fresh conversation.
  await newChatButton.click();

  // Confirm the new conversation is not still marked as Temporary Chat.
  await page.waitForFunction(() => {
    return new URL(location.href)
      .searchParams.get("temporary-chat") !== "true";
  }, { timeout: 15000 });

  await page.waitForSelector(SELECTORS.textarea, {
    visible: true,
    timeout: 30000
  });

  // Enable Temporary Chat for the new conversation.
  await enterTemporaryChat();

  // Verify that the URL now indicates Temporary Chat.
  await page.waitForFunction(() => {
    return new URL(location.href)
      .searchParams.get("temporary-chat") === "true";
  }, { timeout: 15000 });

  // Refuse to continue if the supposedly new conversation has existing replies.
  const oldResponses = await page.$$eval(
    "[data-response-body]",
    nodes => nodes.length
  );

  if (oldResponses !== 0) {
    throw new ApiError(
      "New Temporary Chat is not empty",
      {
        type: "server_error",
        code: "new_chat_not_empty",
        status: 502
      }
    );
  }

  console.log("New Temporary Chat created and verified.");
  console.log("Temporary Chat URL:", page.url());

  return true;
}

// Validate messages and build the latest user prompt plus image attachments.
function buildChatRequest(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new ApiError("Missing messages", {
      type: "invalid_request_error",
      code: "missing_messages",
      status: 400
    });
  }

  const instructions = messages
    .filter(m => {
      const role = String(m.role || "").toLowerCase();
      return role === "system" || role === "developer";
    })
    .map(m => getTextContent(m.content))
    .filter(Boolean);

  const current = [...messages].reverse().find(
    m => String(m.role || "user").toLowerCase() === "user"
  );

  if (!current) {
    throw new ApiError("Missing current user message", {
      type: "invalid_request_error",
      code: "missing_user_message",
      status: 400
    });
  }

  const imageDataUrls = [];
  const textParts = [];

  if (typeof current.content === "string") {
    textParts.push(current.content);
  } else if (Array.isArray(current.content)) {
    for (const part of current.content) {
      if (!part) continue;

      if (part.type === "text") {
        textParts.push(part.text || "");
        continue;
      }

      if (part.type === "image_url") {
        const imageUrl = typeof part.image_url === "string"
          ? part.image_url
          : part.image_url && part.image_url.url;

        if (typeof imageUrl !== "string" ||
            !/^data:image\/[a-z0-9.+-]+;base64,/i.test(imageUrl)) {
          throw new ApiError("Image must be a Base64 data URL", {
            type: "invalid_request_error",
            code: "invalid_image_data",
            status: 400
          });
        }

        imageDataUrls.push(imageUrl);
        continue;
      }

      throw new ApiError("Unsupported user content type: " + part.type, {
        type: "invalid_request_error",
        code: "unsupported_content_type",
        status: 400
      });
    }
  } else {
    throw new ApiError("Invalid current user content", {
      type: "invalid_request_error",
      code: "invalid_message_content",
      status: 400
    });
  }

  const currentText = textParts.join("\n");

  if (!currentText.trim() && imageDataUrls.length === 0) {
    throw new ApiError("Current request is empty", {
      type: "invalid_request_error",
      code: "empty_request",
      status: 400
    });
  }

  const sections = [];

  if (instructions.length) {
    sections.push("## Instructions\n" + instructions.join("\n\n"));
  }

  sections.push("## Current request\nUSER:\n" + currentText);

  return {
    fullMessage: sections.join("\n\n"),
    imageDataUrls
  };
}

// Decode Base64 image data URLs, upload them through ChatGPT, and verify completion.
async function uploadImageDataUrls(imageDataUrls) {
  if (!imageDataUrls || imageDataUrls.length === 0) return;

  const os = require("os");
  const tempDir = await fs.promises.mkdtemp(
    require("path").join(os.tmpdir(), "koharu-proxy-")
  );

  let uploadCleanup = null;
  let uploadTimeout = null;
  try {
    const extensions = {
      "image/png": "png",
      "image/jpeg": "jpg",
      "image/webp": "webp",
      "image/gif": "gif",
      "image/bmp": "bmp",
      "image/avif": "avif"
    };

    const filePaths = [];
    const fileNames = [];

    const isUploadRequest = request => {
      try {
        const url = new URL(request.url());
        return url.pathname.includes('/backend-api/files') ||
          url.pathname.includes('/files/process_upload_stream') ||
          /\/files\/[^/]+\/raw$/.test(url.pathname);
      } catch {
        return false;
      }
    };

    const uploadState = {
      rawFinished: new Set(),
      processAccepted: new Set(),
      settled: false
    };

    let resolveUploadCompletion;
    let rejectUploadCompletion;

    const uploadCompletion = new Promise((resolve, reject) => {
      resolveUploadCompletion = resolve;
      rejectUploadCompletion = reject;
    });

    // Prevent an early rejection from becoming unhandled before await.
    uploadCompletion.catch(() => {});

    const isRawUpload = request => {
      try {
        const url = new URL(request.url());
        return request.method() === 'PUT' && /\/files\/[^/]+\/raw$/.test(url.pathname);
      } catch {
        return false;
      }
    };

    const isProcessUpload = request => {
      try {
        const url = new URL(request.url());
        return url.pathname.includes('/files/process_upload_stream');
      } catch {
        return false;
      }
    };

    const failUpload = error => {
      if (uploadState.settled) return;
      uploadState.settled = true;
      rejectUploadCompletion(error);
    };

    const checkUploadCompletion = () => {
      if (uploadState.settled) return;

      if (
        uploadState.rawFinished.size >= imageDataUrls.length &&
        uploadState.processAccepted.size >= imageDataUrls.length
      ) {
        uploadState.settled = true;
        resolveUploadCompletion();
      }
    };

    const onUploadRequest = request => {
      if (!isUploadRequest(request)) return;
      const url = new URL(request.url());
      console.log('[UPLOAD NETWORK] REQUEST', request.method(), url.pathname);
    };

    const onUploadResponse = response => {
      const request = response.request();
      if (!isUploadRequest(request)) return;

      const url = new URL(response.url());
      console.log('[UPLOAD NETWORK] RESPONSE', response.status(), url.pathname);

      if (isRawUpload(request) || isProcessUpload(request)) {
        if (response.status() < 200 || response.status() >= 300) {
          failUpload(new ApiError(
            'Image upload HTTP error: ' + response.status() + ' ' + url.pathname,
            { type: 'server_error', code: 'image_upload_failed', status: 502 }
          ));
          return;
        }
      }

      if (isProcessUpload(request)) {
        uploadState.processAccepted.add(request);
        checkUploadCompletion();
      }
    };

    const onUploadFinished = request => {
      if (!isUploadRequest(request)) return;
      const url = new URL(request.url());
      console.log('[UPLOAD NETWORK] FINISHED', request.method(), url.pathname);

      if (isRawUpload(request)) {
        uploadState.rawFinished.add(request);
        checkUploadCompletion();
      }
    };

    const onUploadFailed = request => {
      if (!isUploadRequest(request)) return;

      const url = new URL(request.url());
      const errorText = request.failure()?.errorText || 'unknown';

      // ChatGPT may abort the processing stream after its HTTP response.
      if (isProcessUpload(request) && uploadState.processAccepted.has(request)) {
        console.log('[UPLOAD NETWORK] STREAM CLOSED AFTER RESPONSE', errorText);
        return;
      }

      console.log('[UPLOAD NETWORK] FAILED', request.method(), url.pathname, errorText);
      failUpload(new ApiError(
        'Image upload request failed: ' + errorText,
        { type: 'server_error', code: 'image_upload_failed', status: 502 }
      ));
    };
    uploadCleanup = () => {
      page.off('request', onUploadRequest);
      page.off('response', onUploadResponse);
      page.off('requestfinished', onUploadFinished);
      page.off('requestfailed', onUploadFailed);
    };

    for (let i = 0; i < imageDataUrls.length; i++) {
      const match = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=\r\n]+)$/i.exec(
        imageDataUrls[i]
      );

      if (!match) {
        throw new ApiError("Malformed Base64 image data", {
          type: "invalid_request_error",
          code: "invalid_image_data",
          status: 400
        });
      }

      const mimeType = match[1].toLowerCase();
      const extension = extensions[mimeType];

      if (!extension) {
        throw new ApiError("Unsupported image format: " + mimeType, {
          type: "invalid_request_error",
          code: "unsupported_image_format",
          status: 400
        });
      }

      const base64 = match[2].replace(/\s/g, "");

      if (!base64 || base64.length % 4 === 1) {
        throw new ApiError("Invalid Base64 image payload", {
          type: "invalid_request_error",
          code: "invalid_image_data",
          status: 400
        });
      }

      const buffer = Buffer.from(base64, "base64");

      console.log("[IMAGE DIAGNOSTIC]", {
        declaredMime: mimeType,
        selectedExtension: extension,
        byteLength: buffer.length,
        first16Bytes: buffer.subarray(0, 16).toString("hex")
      });

      if (!buffer.length) {
        throw new ApiError("Decoded image is empty", {
          type: "invalid_request_error",
          code: "empty_image",
          status: 400
        });
      }

      const fileName = "manga-page-" + i + "." + extension;
      const filePath = require("path").join(tempDir, fileName);

      await fs.promises.writeFile(filePath, buffer);

      filePaths.push(filePath);
      fileNames.push(fileName);
    }

    const input = await page.$(
      'input[aria-label="Attach photos"]'
    );

    if (!input) {
      throw new Error("ChatGPT image upload input not found");
    }

    page.on('request', onUploadRequest);
    page.on('response', onUploadResponse);
    page.on('requestfinished', onUploadFinished);
    page.on('requestfailed', onUploadFailed);

    await input.uploadFile(...filePaths);

    await page.waitForFunction(
      names => {
        const root = document.querySelector(
          "[data-composer-attachments]"
        );

        if (!root) return false;

        return names.every(name =>
          Array.from(root.querySelectorAll("img")).some(img =>
            img.alt === name &&
            img.complete &&
            img.naturalWidth > 0
          )
        );
      },
      { timeout: 30000 },
      fileNames
    );

    console.log(
      "[IMAGE PREVIEW LOADED] " + fileNames.length + " image(s)"
    );

    console.log("[IMAGE UPLOAD] Waiting for upload completion events...");
    await Promise.race([
      uploadCompletion,
      new Promise((_, reject) => {
        uploadTimeout = setTimeout(() => {
          reject(new ApiError(
            'Timed out waiting for image upload completion',
            { type: 'server_error', code: 'image_upload_timeout', status: 504 }
          ));
        }, 60000);
      })
    ]);
    console.log("[IMAGE UPLOAD] Upload completed and accepted by ChatGPT.");
  } finally {
    if (uploadTimeout) clearTimeout(uploadTimeout);
    if (uploadCleanup) uploadCleanup();
    await fs.promises.rm(tempDir, {
      recursive: true,
      force: true
    });
  }
}

// Replace the ChatGPT composer contents with text and verify the inserted value.
async function fillPromptOnly(text) {
  const selector = SELECTORS.textarea;
  const expectedText = String(text);

  await page.waitForSelector(selector, {
    visible: true,
    timeout: 30000
  });

  await page.click(selector);

  await page.keyboard.down("Control");
  try {
    await page.keyboard.press("A");
  } finally {
    await page.keyboard.up("Control");
  }

  await page.keyboard.press("Backspace");

  const client = await page.createCDPSession();

  try {
    await client.send("Input.insertText", {
      text: expectedText
    });
  } finally {
    await client.detach();
  }

  const actualText = await page.$eval(selector, el => {
    return Array.from(el.children).map(paragraph => {
      if (paragraph.hasAttribute("data-empty-paragraph")) {
        return "";
      }

      return paragraph.textContent;
    }).join("\n");
  });

  if (actualText !== expectedText) {
    throw new Error(
      "Prompt input mismatch: expected " +
      expectedText.length + " characters, got " +
      actualText.length
    );
  }

  console.log("[PROMPT VERIFIED] " + expectedText.length + " characters");
}

// Wait for a usable Send button and submit the current prompt and attachments.
async function clickSendButton() {
  const sendSelector = 'button[aria-label="Send"]';

  await page.waitForSelector(sendSelector, {
    visible: true,
    timeout: 15000
  });

  const stateHandle = await page.waitForFunction(
    selector => {
      const alerts = Array.from(
        document.querySelectorAll('[role="alert"]')
      );

      const errorText = alerts
        .map(node => node.innerText || node.textContent || "")
        .join("\n")
        .trim();

      if (/upload failed|unable to upload|image_parse_error|couldn't process this image/i.test(errorText)) {
        return {
          status: "upload_failed",
          message: errorText.slice(0, 500)
        };
      }

      const button = document.querySelector(selector);

      if (button && !button.disabled) {
        return { status: "ready" };
      }

      return false;
    },
    { timeout: 30000 },
    sendSelector
  ).catch(err => {
    if (err.name === "TimeoutError") {
      return null;
    }
    throw err;
  });

  const state = stateHandle
    ? await stateHandle.jsonValue()
    : null;

  if (!state) {
    throw new ApiError(
      "ChatGPT Send button did not become enabled. Check attachment upload status.",
      {
        type: "timeout",
        code: "send_button_timeout",
        status: 504
      }
    );
  }

  if (state.status === "upload_failed") {
    console.error("[IMAGE UPLOAD FAILED]", state.message);

    throw new ApiError(
      "ChatGPT image upload failed: " + state.message,
      {
        type: "server_error",
        code: "image_upload_failed",
        status: 502,
        details: state.message
      }
    );
  }

  const sendButton = await page.$(sendSelector);

  if (!sendButton) {
    throw new ApiError("ChatGPT Send button not found", {
      type: "server_error",
      code: "send_button_not_found",
      status: 502
    });
  }

  if (await sendButton.evaluate(button => button.disabled)) {
    throw new ApiError("ChatGPT Send button became disabled before click", {
      type: "server_error",
      code: "send_button_disabled",
      status: 502
    });
  }

  await sendButton.click();
  console.log("[SEND] Prompt and attachments submitted.");
}


// Run a complete ChatGPT Temporary Chat request and return the captured reply.
async function sendMessage(messages) {
  // Parse the request before touching the browser.
  const request = buildChatRequest(messages);
  const fullMessage = request.fullMessage;
  const imageDataUrls = request.imageDataUrls;

  await ensureBrowserReady();
  await page.bringToFront();

  await startNewTemporaryChat();

  await page.waitForSelector(SELECTORS.textarea, {
    visible: true,
    timeout: 30000
  });

  const previousIds = await page.$$eval(
    '[data-response-body]',
    nodes => nodes
      .map(node => node.getAttribute('data-response-body'))
      .filter(Boolean)
  );

  console.log(
    "Sending request: " + fullMessage.length +
    " characters, " + imageDataUrls.length + " image(s)"
  );

  // Attach and verify every image before entering or sending the prompt.
  await uploadImageDataUrls(imageDataUrls);

  await fillPromptOnly(fullMessage);

  // Send only after image and text verification succeeded.
  await clickSendButton();

  recordPromptUsage(fullMessage);

  const reply = await waitForNewAssistantReply(
    previousIds,
    {
      startTimeoutMs: 120000,
      totalTimeoutMs: 600000,
      stableMs: 4000,
      noStopFallbackMs: 10000
    }
  );

  if (!reply || !reply.trim()) {
    throw new ApiError("Empty assistant response", {
      type: "server_error",
      code: "invalid_reply",
      status: 502
    });
  }

  const finalReply = reply.trim();

  recordReplyUsage(finalReply);

  return finalReply;
}

// Reload the active ChatGPT page with the supplied Puppeteer navigation options.
async function reloadPage(options = { waitUntil: "domcontentloaded" }) { 
  if (!page) throw new ApiError("Page is not defined"); 
  await page.reload(options); 
}

// Poll the latest rendered ChatGPT response until its text stops changing.
async function waitForResponseStable({ idleMs = 1200, timeoutMs = 45000 } = {}) {
  const start = Date.now(); 
  await page.waitForSelector('div.markdown', { visible: true, timeout: timeoutMs });
  let last = ''; 
  let lastChange = Date.now();
  
  while (Date.now() - start < timeoutMs) {
    const current = await page.evaluate(() => { 
      const nodes = Array.from(document.querySelectorAll('div.markdown')); 
      const last = nodes[nodes.length - 1]; 
      return last ? last.innerText : ''; 
    });
    if (current !== last) { 
      last = current; 
      lastChange = Date.now(); 
    }
    if (Date.now() - lastChange >= idleMs) return true; 
    await sleep(250);
  }
}

// Delete the currently selected ChatGPT conversation using the website controls.
async function deleteCurrentChat(mode = 1) {
  try {
    if (mode === 1) {
      await page.goto(`${CHAT_URL.replace(/\/$/, "")}${PROJECT_LINK}`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector("#thread > div > div.relative.flex.basis-auto.flex-col.grow > div > div > div > div.mt-8.mb-14.contain-inline-size", { timeout: 30_000 });
      await sleep(500);
    }
    const itemSel = ".group.relative.flex.flex-col.gap-1.p-3";
    await page.waitForSelector(itemSel, { timeout: 30_000 });
    const targetItem = await page.$(itemSel); 
    if (!targetItem) return;
    await targetItem.hover(); 
    await sleep(200);
    const menuButton = await targetItem.$("button svg.icon"); 
    if (!menuButton) return;
    await menuButton.click();
    await clickElement('[data-testid="delete-chat-menu-item"]');
    await clickElement('[data-testid="delete-conversation-confirm-button"] > div');
    console.log("🗑️ Conversation deleted.");
  } catch (err) { 
    console.warn("Could not delete the conversation (non-fatal):", err?.message || err);
  }
}

// Delete up to 50 conversations from the configured ChatGPT project.
async function deleteAllChat() {
  try {
    await page.goto("https://chat.openai.com/chat", { waitUntil: "domcontentloaded" });
    await clickElement(`a[href="${PROJECT_LINK}"]`);
    await sleep(2000);
    await page.waitForSelector(".group.relative.flex.flex-col.gap-1.p-3", { visible: true, timeout: 30_000 });
    for (let i = 0; i < 50; i++) { 
      await deleteCurrentChat(2); 
      await reloadPage(); 
      await sleep(500); 
    }
  } catch (err) { 
    console.warn("Bulk conversation deletion failed (non-fatal):", err?.message || err);
  }
}
// ---------- Response capture ----------
// Read the latest rendered ChatGPT reply, retrying briefly while the DOM settles.
async function getLastReply() {
  const MAX_RETRIES = 5;  // Limit DOM capture retries.
  const DELAY_MS = 1000;  // Wait one second between retries.
  let retries = 0;

  while (retries < MAX_RETRIES) {
    try {
      // Read the latest reply from the rendered Markdown blocks.
      const lastReply = await page.$$eval("div.markdown", (divs) => {
        const last = divs[divs.length - 1];
        if (last) {
          // Remove provider UI elements that are not part of the reply.
          last.querySelectorAll(
            ".flex.items-center.text-token-text-secondary.px-4.py-2.text-xs.font-sans.justify-between.h-9.bg-token-sidebar-surface-primary.select-none.rounded-t-2xl, .flex.gap-1.items-center.select-none.py-1, .flex.items-center.gap-1.py-1.select-none"
          ).forEach((el) => el.remove());

          // Format scrollable code content as a fenced block.
          last.querySelectorAll(".overflow-y-auto.p-4").forEach((el) => {
            el.innerText = `\`\`\`\n${el.innerText.trim()}\n\`\`\``;
          });

          return last.innerText.trim();
        }
        return null;
      });

      if (lastReply) return lastReply;

      throw new Error("no reply yet");
    } catch {
      retries++;
      if (retries === MAX_RETRIES) {
        throw new ApiError("Failed to capture reply after retries", {
          type: "server_error",
          code: "capture_reply_failed",
          status: 504,
        });
      }
      await sleep(DELAY_MS);
    }
  }
}

// ---------- Exports ----------
module.exports = {
  connectBrowser,
  initBrowser,
  ensureBrowserReady,
  buildChatRequest,
  ApiError,
  sendMessage,              // Non-streaming request helper.
  startStream,              // Event-based response observer.
  sendTemporaryMessage: sendMessage,
  sendTemperaryMessage: sendMessage,
  deleteTemporaryChat,
  deleteCurrentChat,
  reloadPage,
  deleteAllChat,
  // Close the Chrome process only when this module started it; otherwise disconnect.
  closeBrowser: async () => {
    try {
      await sleep(500);
    } catch {}

    const browserToClose = browser;
    const ownedChromePid = chromeStartedByProxy ? chromeProcessPid : null;

    // Close a proxy-owned Chrome process gracefully through Puppeteer first.
    if (chromeStartedByProxy) {
      if (browserToClose) {
        console.log("Closing Chrome gracefully through Puppeteer...");

        let closeTimer;

        try {
          await Promise.race([
            browserToClose.close(),
            new Promise((_, reject) => {
              closeTimer = setTimeout(
                () => reject(new Error("Chrome graceful shutdown timeout")),
                5000
              );
            })
          ]);

          console.log("Puppeteer closed Chrome.");
        } catch (err) {
          console.error("Puppeteer close failed:", err.message);
        } finally {
          if (closeTimer) clearTimeout(closeTimer);
        }
      }

      // Fall back to terminating only the Chrome process tree started by this proxy.
      if (ownedChromePid) {
        let chromeStillRunning = false;

        try {
          process.kill(ownedChromePid, 0);
          chromeStillRunning = true;
        } catch {}

        if (chromeStillRunning) {
          console.log(
            `Chrome PID ${ownedChromePid} is still running. Using taskkill fallback...`
          );

          await new Promise((resolve) => {
            const killer = spawn(
              "taskkill.exe",
              ["/PID", String(ownedChromePid), "/T", "/F"],
              {
                windowsHide: true,
                stdio: "ignore"
              }
            );

            killer.on("error", (err) => {
              console.error("taskkill launch failed:", err.message);
              resolve();
            });

            killer.on("close", (code) => {
              console.log(`Chrome taskkill finished with code ${code}.`);
              resolve();
            });
          });
        } else {
          console.log("Chrome process has already exited.");
        }
      }
    } else if (browserToClose) {
      // Chrome không do Proxy tạo: chỉ ngắt kết nối.
      try {
        console.log("Disconnecting from externally managed Chrome...");
        browserToClose.disconnect();
      } catch (err) {
        console.error("Chrome disconnect error:", err.message);
      }
    }

    browser = null;
    page = null;
    browserConnected = false;
    chromeStartedByProxy = false;
    chromeProcessPid = null;
  }
};
