// Carried context: what Claude Code writes into a conversation's transcript that the client's
// history does not hold, kept word for word so a rebuild in another process renders the prefix
// Claude Code sent live. Claude's thinking is bound to that prefix, so a rebuild without it loses
// every earlier thinking block (diag/THINKING-BINDING.md).

import type { ContentBlock } from "cc-session-io";
import { Type } from "typebox";
import { Value } from "typebox/value";

export interface ContextPayload {
  type: string;
  [key: string]: unknown;
}

/** A context record (environment, model, date, …) and the run of same-role messages it followed. */
export interface ContextAttachment {
  group: number;
  attachment: ContextPayload;
}

/** Claude Code's synthetic turn after replayed tool results, and the replay prompt after it. */
export interface TurnBoundary {
  /** The role group of the synthetic assistant turn; the replay prompt is the next group. */
  group: number;
  /** Tool results in the user group the boundary follows. */
  results: number;
  prompt: string | ContentBlock[];
}

/** Claude Code follows each image it sends with a text block naming the file it saved it to. */
export interface ResultImages {
  toolUseId: string;
  /** One note per image, in order. */
  notes: string[];
}

/** The same notes for a prompt's images, which follow the whole prompt as a message of their own. */
export interface PromptImages {
  group: number;
  /** Images in the group's prompts up to and including this one. */
  images: number;
  notes: string[];
}

export interface CarriedContext {
  attachments: ContextAttachment[];
  boundaries: TurnBoundary[];
  resultImages: ResultImages[];
  promptImages: PromptImages[];
}

export const NO_CONTEXT: CarriedContext = {
  attachments: [],
  boundaries: [],
  resultImages: [],
  promptImages: [],
};

const Group = Type.Integer({ minimum: 0 });
// Checked rather than parsed: parsing strips unknown keys, and the records must stay verbatim.
const CARRIED_CONTEXT_SCHEMA = Type.Object({
  attachments: Type.Array(
    Type.Object({ group: Group, attachment: Type.Object({ type: Type.String() }) }),
  ),
  boundaries: Type.Array(
    Type.Object({
      group: Group,
      results: Type.Integer({ minimum: 0 }),
      prompt: Type.Union([Type.String(), Type.Array(Type.Object({ type: Type.String() }))]),
    }),
  ),
  // Absent from contexts saved before images were carried, whose thinking is still worth keeping.
  resultImages: Type.Optional(
    Type.Array(Type.Object({ toolUseId: Type.String(), notes: Type.Array(Type.String()) })),
  ),
  promptImages: Type.Optional(
    Type.Array(
      Type.Object({
        group: Group,
        images: Type.Integer({ minimum: 1 }),
        notes: Type.Array(Type.String()),
      }),
    ),
  ),
});

/** Saved context read back from outside the process. Anything that does not match is unusable,
 *  and the rebuild falls back to rendering without it. */
export function readCarriedContext(value: unknown): CarriedContext | null {
  return Value.Check(CARRIED_CONTEXT_SCHEMA, value)
    ? { ...NO_CONTEXT, ...(value as CarriedContext) }
    : null;
}
