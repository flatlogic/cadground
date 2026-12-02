import type { ChatQuestion } from "../codex/ChatQuestions";
import "./chat-questions.scss";

export function chatQuestionCard(question: ChatQuestion, answer: (value: string | null) => Promise<void>): HTMLElement {
  const card = document.createElement(question.delivery === "delivered" ? "details" : "section");
  card.className = "codex-chat-question";
  card.dataset.questionId = question.id;
  card.dataset.questionVersion = String(question.updatedAt);
  const heading = document.createElement(question.delivery === "delivered" ? "summary" : "strong");
  heading.textContent = question.delivery === "delivered"
    ? `${question.answer === null ? "Skipped" : "Answered"} · ${question.question}` : "Question for you";
  card.append(heading);
  if (question.delivery === "delivered") {
    const result = document.createElement("p");
    result.textContent = question.answer ?? "You skipped this question.";
    card.append(result);
    return card;
  }
  card.setAttribute("role", "group");
  card.setAttribute("aria-labelledby", `question-${question.id}`);
  const title = document.createElement("p");
  title.id = `question-${question.id}`;
  title.className = "codex-chat-question-title";
  title.textContent = question.question;
  const hint = document.createElement("p");
  hint.className = "codex-chat-question-status";
  hint.textContent = question.delivery === "pending" ? "Answer when you're ready. The agent can continue working."
    : question.delivery === "sending" ? "Sending your answer…"
    : question.delivery === "failed" ? question.error ?? "Your answer could not be delivered. Retry below."
    : "Answer saved. It will be sent after the current task finishes. You can also send it below when the agent is idle.";
  if (question.delivery === "failed") hint.setAttribute("role", "alert");
  card.append(title, hint);
  const form = document.createElement("form");
  const choices = document.createElement("div");
  choices.className = "codex-chat-question-choices";
  const input = document.createElement("textarea");
  const draftKey = `cadground.questionDraft:${question.id}`;
  input.rows = 2;
  input.maxLength = 6000;
  input.required = true;
  input.setAttribute("aria-label", `Your answer: ${question.question}`);
  input.placeholder = question.options.length ? "Choose an option or type your own answer…" : "Type your answer…";
  input.value = question.answer === null ? "" : question.answer ?? sessionStorage.getItem(draftKey) ?? "";
  input.disabled = question.answer !== undefined;
  for (const option of question.options) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = option;
    button.setAttribute("aria-pressed", String(input.value === option));
    button.disabled = question.answer !== undefined;
    button.addEventListener("click", () => {
      input.value = option;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.focus();
    });
    choices.append(button);
  }
  input.addEventListener("input", () => {
    sessionStorage.setItem(draftKey, input.value);
    for (const option of choices.querySelectorAll("button")) option.setAttribute("aria-pressed", String(option.textContent === input.value));
  });
  const actions = document.createElement("div");
  actions.className = "codex-chat-question-actions";
  const send = document.createElement("button");
  send.type = "submit";
  send.textContent = question.delivery === "failed" ? "Retry answer" : question.answer !== undefined ? "Send saved answer" : "Send answer";
  const skip = document.createElement("button");
  skip.type = "button";
  skip.textContent = "Skip";
  skip.hidden = question.answer !== undefined;
  actions.append(send, skip);
  form.append(choices, input, actions);
  card.append(form);
  let submitting = question.delivery === "sending";
  send.disabled = submitting;
  skip.disabled = submitting;
  const submit = async (value: string | null) => {
    if (submitting) return;
    submitting = true;
    send.disabled = true;
    skip.disabled = true;
    try {
      await answer(value);
      sessionStorage.removeItem(draftKey);
    } catch (error) {
      hint.textContent = error instanceof Error ? error.message : "Could not deliver your answer. Please retry.";
      hint.setAttribute("role", "alert");
    } finally {
      submitting = false;
      send.disabled = false;
      skip.disabled = false;
    }
  };
  form.addEventListener("submit", event => {
    event.preventDefault();
    const value = question.answer !== undefined ? question.answer : input.value.trim();
    if (value !== null && !value) return;
    void submit(value);
  });
  skip.addEventListener("click", () => { void submit(null); });
  return card;
}
