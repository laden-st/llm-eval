import { For, Show } from "solid-js";

import type { Attempt, Grade, Run } from "./api.ts";
import { decimal, graderName, visible } from "./format.ts";
import { Mark, Text } from "./ui.tsx";

/** What the diff and the Case Inspector show of an attempt in the same way. */

export function AttemptMark(props: { attempt: Attempt }) {
  const word = () => {
    const { status, passed } = props.attempt;
    if (status !== "ok") return status;
    return passed ? "pass" : "fail";
  };
  return <Mark word={word()} />;
}

export function Answer(props: { attempt: Attempt }) {
  return (
    <>
      <Show when={props.attempt.error}>
        {(error) => (
          <p class="text-bad my-2 break-words">
            {error().code}: {visible(error().message)}
          </p>
        )}
      </Show>
      <Show when={props.attempt.outputText !== null} fallback={<p class="text-muted my-2">There is no answer.</p>}>
        <Text label="Answer" text={props.attempt.outputText ?? ""} />
      </Show>
    </>
  );
}

function resultOf({ passed }: Grade): string {
  if (passed === null) return "metric only";
  return passed ? "pass" : "fail";
}

/** A line for each field. */
function detailsOf({ details }: Grade): string {
  const lines = Object.entries(details).map(([name, value]) => `${name}: ${JSON.stringify(value)}`);
  return visible(lines.join("\n"));
}

export function Grades(props: { run: Run; attempt: Attempt }) {
  return (
    <Show when={props.attempt.grades.length > 0} fallback={<p class="text-muted my-2">There is no grade.</p>}>
      <div class="scroll">
        <table class="w-full">
          <thead>
            <tr>
              <th>Grader</th>
              <th>Result</th>
              <th class="number">Score</th>
              <th>Details</th>
            </tr>
          </thead>
          <tbody>
            <For each={props.attempt.grades} keyed={({ graderIndex }) => graderIndex}>
              {(grade) => (
                <tr>
                  <td>{graderName(props.run, grade().graderIndex)}</td>
                  <td>
                    <Mark word={resultOf(grade())} />
                  </td>
                  <td class="number">{decimal(grade().score)}</td>
                  <td class="min-w-48 font-mono text-xs break-words whitespace-pre-wrap">{detailsOf(grade())}</td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
      </div>
    </Show>
  );
}

interface Message {
  role: string;
  content: string;
}

function isMessage(one: unknown): one is Message {
  return (
    typeof one === "object" && one !== null && "role" in one && "content" in one && typeof one.content === "string"
  );
}

/** The messages of a chat request, or `null` if it is one of a program or a tool. */
function messagesOf(request: unknown): Message[] | null {
  if (typeof request !== "object" || request === null || !("messages" in request)) return null;
  const { messages } = request;
  return Array.isArray(messages) && messages.every(isMessage) ? messages : null;
}

/** Messages with their line breaks, and everything else of the request as JSON. */
export function Request(props: { request: unknown }) {
  const rest = () => {
    if (messagesOf(props.request) === null) return props.request;
    const { messages: _messages, ...others } = props.request as Record<string, unknown>;
    return others;
  };
  return (
    <details>
      <summary class="cursor-pointer py-1 font-medium">Request, redacted</summary>
      <div class="flex flex-col gap-2">
        <For each={messagesOf(props.request)} keyed={false}>
          {(message) => (
            <div>
              <div class="text-muted text-xs">{visible(String(message().role))}</div>
              <Text label={`Message of ${visible(String(message().role))}`} text={message().content} />
            </div>
          )}
        </For>
        <Text label="Request" text={JSON.stringify(rest(), null, 2)} />
      </div>
    </details>
  );
}
