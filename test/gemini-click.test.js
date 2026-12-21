const assert = require("node:assert/strict");
const test = require("node:test");
const {
  clickGeminiTemporaryChatButton,
  normalizeGeminiJsonReply
} = require("../gemini");

function createButton({ click, evaluate }) {
  return {
    click: click || (async () => {}),
    evaluate: evaluate || (async callback => callback({
      isConnected: true,
      disabled: false,
      getAttribute: () => null,
      click: () => {}
    }))
  };
}

test("uses a DOM click when another element covers the Temporary Chat button", async () => {
  let domClicks = 0;
  const button = createButton({
    click: async () => {
      throw new Error("Node is covered by <a> at the click point");
    },
    evaluate: async callback => callback({
      isConnected: true,
      disabled: false,
      getAttribute: () => null,
      click: () => { domClicks += 1; }
    })
  });

  await clickGeminiTemporaryChatButton(button);

  assert.equal(domClicks, 1);
});

test("uses the normal pointer click when it succeeds", async () => {
  let pointerClicks = 0;
  let evaluations = 0;
  const button = createButton({
    click: async () => { pointerClicks += 1; },
    evaluate: async () => { evaluations += 1; }
  });

  await clickGeminiTemporaryChatButton(button);

  assert.equal(pointerClicks, 1);
  assert.equal(evaluations, 0);
});

test("does not hide unrelated pointer click errors", async () => {
  const button = createButton({
    click: async () => {
      throw new Error("Element is detached from the document");
    },
    evaluate: async () => {
      assert.fail("DOM fallback should not run for unrelated click errors");
    }
  });

  await assert.rejects(
    clickGeminiTemporaryChatButton(button),
    /Element is detached from the document/
  );
});

test("does not activate a disabled button through the DOM fallback", async () => {
  let domClicks = 0;
  const button = createButton({
    click: async () => {
      throw new Error("Node is covered by <a> at the click point");
    },
    evaluate: async callback => callback({
      isConnected: true,
      disabled: true,
      getAttribute: () => null,
      click: () => { domClicks += 1; }
    })
  });

  await assert.rejects(
    clickGeminiTemporaryChatButton(button),
    /Gemini Temporary Chat button is disabled/
  );
  assert.equal(domClicks, 0);
});

test("repairs unescaped quotation marks in Gemini JSON values", () => {
  const malformed = '{"001":"I was called","002":""ĐỒ BÉO"","003":""XẤU XÍ""}';

  const normalized = normalizeGeminiJsonReply(malformed);

  assert.deepEqual(JSON.parse(normalized), {
    "001": "I was called",
    "002": '"ĐỒ BÉO"',
    "003": '"XẤU XÍ"'
  });
});

test("preserves valid JSON replies and ordinary prose", () => {
  const validJson = '{"002":"\\"FAT\\""}';
  const prose = "Gemini returned a plain-text answer.";

  assert.equal(normalizeGeminiJsonReply(validJson), validJson);
  assert.equal(normalizeGeminiJsonReply(prose), prose);
});