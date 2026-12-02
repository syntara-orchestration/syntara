import { z } from 'zod';

/** One JSON command per stdin line. Unknown extra fields are tolerated for forward compatibility. */
const commandId = z.union([z.string(), z.number()]);
const target = {
  selector: z.string().min(1).optional(),
  role: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
  exact: z.boolean().optional(),
};
const markFields = {
  checkId: z.string().min(1).optional(),
  checkKey: z.string().optional(),
  leg: z.enum(['desktop', 'phone', 'backend']).optional(),
  verdict: z.enum(['pass', 'fail', 'blocked', 'needs-human']).optional(),
  observation: z.string().optional(),
  notes: z.string().optional(),
  notRun: z.boolean().optional(),
  evidenceIds: z.array(z.string()).optional(),
};

const goto = z.object({ op: z.literal('goto'), url: z.string() }).loose();
const snapshot = z.object({ op: z.literal('snapshot') }).loose();
const waitFor = z
  .object({
    op: z.literal('waitFor'),
    state: z.enum(['visible', 'hidden']).optional(),
    timeoutMs: z.number().optional(),
    ...target,
  })
  .loose();
const inspectValue = z
  .object({
    op: z.literal('inspectValue'),
    expectedText: z.string().optional(),
    ...target,
  })
  .loose();
const resize = z.object({ op: z.literal('resize'), width: z.number(), height: z.number() }).loose();
const wheel = z
  .object({ op: z.literal('wheel'), deltaX: z.number().optional(), deltaY: z.number().optional(), ...target })
  .loose();
const click = z
  .object({
    op: z.literal('click'),
    waitForResponse: z
      .object({ method: z.string(), path: z.string(), timeoutMs: z.number().optional() })
      .loose()
      .optional(),
    ...target,
  })
  .loose();
const hover = z.object({ op: z.literal('hover'), ...target }).loose();
const press = z.object({ op: z.literal('press'), key: z.string() }).loose();
const download = z.object({ op: z.literal('download'), ...target }).loose();
const upload = z.object({ op: z.literal('upload'), fileId: z.string(), ...target }).loose();
const fill = z.object({ op: z.literal('fill'), text: z.string(), ...target }).loose();
const fillRepeat = z.object({ op: z.literal('fillRepeat'), text: z.string(), count: z.number(), ...target }).loose();
const type = z.object({ op: z.literal('type'), text: z.string(), replace: z.boolean().optional(), ...target }).loose();
const script = z.object({ op: z.literal('script'), path: z.string() }).loose();
const pause = z.object({ op: z.literal('pause') }).loose();
const resume = z.object({ op: z.literal('resume') }).loose();
const status = z.object({ op: z.literal('status'), message: z.string() }).loose();
const mark = z.object({ op: z.literal('mark'), ...markFields }).loose();
const capture = z.object({ op: z.literal('capture'), name: z.string(), ...markFields }).loose();
const videoStart = z.object({ op: z.literal('videoStart') }).loose();
const videoStop = z.object({ op: z.literal('videoStop'), name: z.string(), ...markFields }).loose();
const close = z.object({ op: z.literal('close') }).loose();

export const BrowserCommandSchema = z.discriminatedUnion('op', [
  goto,
  snapshot,
  waitFor,
  inspectValue,
  resize,
  wheel,
  click,
  hover,
  press,
  download,
  upload,
  fill,
  fillRepeat,
  type,
  script,
  pause,
  resume,
  status,
  mark,
  capture,
  videoStart,
  videoStop,
  close,
]);

export type BrowserCommand = z.infer<typeof BrowserCommandSchema>;
export type BrowserCommandId = z.infer<typeof commandId>;

export type BrowserReply =
  | { readonly id: unknown; readonly ok: true; readonly result: unknown }
  | { readonly id: unknown; readonly ok: false; readonly error: string };

/** Extract an optional reply correlation ID from an unvalidated line. */
export function replyId(value: unknown): unknown {
  if (typeof value === 'object' && value !== null && 'id' in value) {
    const parsed = commandId.safeParse(value.id);
    if (parsed.success) return parsed.data;
  }
  return null;
}
