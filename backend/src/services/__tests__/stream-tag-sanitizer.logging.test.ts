/**
 * Finding M5 (PR #701 security check): the stream tag sanitizer writes the first 160 characters of three hidden
 * tags to its logger: `<need>` (a participant's private need and their quoted words), `<need-action>` and
 * `<stage4_walkthrough>`. In the message stream that logger is the API log (services/stream-turn-model.ts builds the
 * sanitizer with `info: message => logger.info(...)`). The other hidden tags log a length only.
 *
 * UNRUN. Written by reading only; never executed. The three "logs no content" cases are expected to FAIL on head
 * f3ba52a9 and to PASS once those three lines log `{length: N}` as the other four do. The control case passes today.
 *
 * Asserts the safe behaviour: the tag is still captured for the caller and hidden from the reply, and no logged
 * line holds any of the tag's content.
 *
 * Fails today on: `expect(lines.join('\n')).not.toContain(MARKER)` in each of the three cases.
 *
 * Run only this file (from the repository root):
 *   npm test --workspace=backend -- src/services/__tests__/stream-tag-sanitizer.logging.test.ts
 * Requires: Node only (jest project `fast`, no database).
 *
 * Limits: it proves the logger received lines and that none holds the marker; it does not pin which line a tag
 * produces or its wording, so a fix may reword or drop a line. The marker stands for the tag's content; content
 * logged in a transformed form (hashed, encoded) would not be caught.
 *
 * Not certain by reading: nothing known. The push sequence (thinking block, then the hidden tag, then a visible
 * reply long enough to leave the trap) is the one stream-tag-sanitizer.test.ts uses in "captures a self-closing
 * need-action tag" and "captures multiple hidden tags from the same preamble".
 */

import { StreamTagSanitizer, type CapturedHiddenTags } from '../stream-tag-sanitizer';

const LONG_VISIBLE = 'This is a long enough visible response to satisfy the fifty character minimum for trap exit.';
const MARKER = 'PROBE_M5_PRIVATE';

/** A sanitizer whose every logged line is kept, fed one hidden tag after the thinking block. */
function logged(tag: string): { lines: string[]; captured: CapturedHiddenTags; visible: string } {
  const lines: string[] = [];
  const s = new StreamTagSanitizer({ info: m => lines.push(m), warn: m => lines.push(m) });
  const visible = s.push('<thinking>t</thinking>\n') + s.push(tag) + s.push(LONG_VISIBLE) + s.flush();
  return { lines, captured: s.captured, visible };
}

describe('StreamTagSanitizer logging (M5)', () => {
  it.each<[string, string, keyof CapturedHiddenTags]>([
    ['need', `<need>{"need":"${MARKER}_NEED","evidence":["${MARKER}_QUOTE"]}</need>`, 'need'],
    ['need-action', `<need-action type="lock" needId="${MARKER}_ID"/>`, 'needAction'],
    ['stage4_walkthrough', `<stage4_walkthrough>${MARKER}_WALK</stage4_walkthrough>`, 'stage4Walkthrough'],
  ])('logs no content of a hidden <%s> tag', (_name, tag, field) => {
    const { lines, captured, visible } = logged(tag);

    // Not vacuous: the tag was parsed and hidden from the reply, and the logger is wired (some line was logged).
    expect(captured[field]).toContain(MARKER);
    expect(visible).toContain(LONG_VISIBLE);
    expect(visible).not.toContain(MARKER);
    expect(lines.length).toBeGreaterThan(0);

    expect(lines.join('\n')).not.toContain(MARKER);
  });

  it('control: a hidden <needs> tag is logged by its length only', () => {
    const { lines, captured } = logged(`<needs>["${MARKER}_LIST"]</needs>`);

    expect(captured.needs).toContain(MARKER);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join('\n')).not.toContain(MARKER);
  });
});
