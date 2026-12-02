/**
 * Minimal text/event-stream reader shared by LiveManager and the observer test kit.
 * Calls `onEvent(name, data)` once per dispatched event; comment lines (keep-alives) are ignored.
 */
export async function readSse(body: AsyncIterable<Uint8Array>, onEvent: (event: string, data: string) => void): Promise<void> {
  const dec = new TextDecoder();
  let buf = ''; let ev = 'message'; let data = '';
  const line = (l: string) => {
    if (l.startsWith('event:')) ev = l.slice(6).trim();
    else if (l.startsWith('data:')) data += (data ? '\n' : '') + l.slice(5).trim();
    else if (l === '') { if (data) onEvent(ev, data); ev = 'message'; data = ''; }
  };
  for await (const chunk of body) {
    buf += dec.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) { line(buf.slice(0, nl).replace(/\r$/, '')); buf = buf.slice(nl + 1); }
  }
  buf += dec.decode();
  if (buf) line(buf.replace(/\r$/, ''));
  line('');
}
