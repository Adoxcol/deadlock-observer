// Patches a checkout of deadlock-api (https://github.com/deadlock-api/deadlock-api, MIT) so its live-events builds and
// runs on Windows outside Docker, for the desktop app. Each change is applied once; running it again changes nothing.
//   node app/live-events/patch.mjs <deadlock-api checkout>
//
// 1. live-events/src/main.rs waits for SIGTERM through tokio::signal::unix, which exists on Unix only: on Windows it
//    waits for Ctrl-C alone (the app ends it with its job object anyway).
// 2. live-events/src/main.rs listens on 0.0.0.0:3000, fixed. HOST and PORT from the environment pick the address
//    (defaults unchanged), so the app keeps it on 127.0.0.1: the telemetry is ahead of the picture and must stay on
//    this PC.
// 3. Only with --old-rust: haste's stringtables.rs uses Vec::push_mut (Rust 1.93+). Older compilers get the same thing
//    written out. Not needed with a current Rust.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [dir, ...flags] = process.argv.slice(2);
if (!dir) { console.error('usage: node app/live-events/patch.mjs <deadlock-api checkout> [--old-rust]'); process.exit(1); }

/** Edits a file with CRLF or LF endings as LF, and writes it back as it was. */
function edit(rel, change) {
  const file = join(dir, rel);
  const raw = readFileSync(file, 'utf8');
  const crlf = raw.includes('\r\n');
  const src = raw.replace(/\r\n/g, '\n');
  const next = change(src);
  if (next === src) { console.log(`unchanged  ${rel}`); return; }
  writeFileSync(file, crlf ? next.replace(/\n/g, '\r\n') : next);
  console.log(`patched    ${rel}`);
}

edit('live-events/src/main.rs', (src) => {
  let s = src;
  const bind = 'let address = SocketAddr::from((Ipv4Addr::UNSPECIFIED, PORT));';
  if (s.includes(bind)) {
    s = s.replace(bind, [
      '// HOST=127.0.0.1 keeps a local (non-Docker) run on this PC; PORT picks its port. Defaults: 0.0.0.0:3000.',
      '    let host = std::env::var("HOST").ok().and_then(|h| h.parse::<Ipv4Addr>().ok()).unwrap_or(Ipv4Addr::UNSPECIFIED);',
      '    let port = std::env::var("PORT").ok().and_then(|p| p.parse::<u16>().ok()).unwrap_or(PORT);',
      '    let address = SocketAddr::from((host, port));',
    ].join('\n'));
  } else if (!s.includes('std::env::var("HOST")')) throw new Error('main.rs: the bind line has changed upstream; patch it by hand');

  if (!s.includes('#[cfg(not(unix))]')) {
    const start = s.indexOf('    let terminate = async {');
    const end = s.indexOf('    tokio::select! {\n        () = ctrl_c', start);
    if (start < 0 || end < 0) throw new Error('main.rs: the shutdown signal code has changed upstream; patch it by hand');
    s = `${s.slice(0, start)}    #[cfg(unix)]\n${s.slice(start, end)}`
      + '    // No SIGTERM on Windows: Ctrl-C (or ending the process) stops it.\n'
      + '    #[cfg(not(unix))]\n    let terminate = core::future::pending::<()>();\n'
      + s.slice(end);
  }
  return s;
});

if (flags.includes('--old-rust')) {
  edit('crates/haste/crates/haste_core/src/stringtables.rs', (src) => src.replace(
    '        self.tables.push_mut(table)\n',
    '        // Vec::push_mut is Rust 1.93+; the same, written out for older compilers.\n'
    + '        let index = self.tables.len();\n        self.tables.push(table);\n        &mut self.tables[index]\n',
  ));
}
