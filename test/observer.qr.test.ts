import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { qrMatrix } from '../web/control/qr.js';

describe('invite QR codes', () => {
  it('encodes an invite as it did when a separate decoder (jsQR) read every length back', () => {
    const grid = qrMatrix('https://synthetic-test-link.trycloudflare.com/#join=12345678')!;
    expect(grid).toHaveLength(33);
    const drawn = grid.map((row: boolean[]) => row.map(Number).join('')).join('\n');
    expect(createHash('sha256').update(drawn).digest('hex')).toBe('2e65b576f9486765a051ff627bc05b3b3ee4ee590cd2cae2264764a3da1697c3');
  });
  it('refuses text that does not fit instead of cutting it', () => {
    expect(qrMatrix('x'.repeat(106))).not.toBeNull();
    expect(qrMatrix('x'.repeat(107))).toBeNull();
  });
  it('has every page file in the installer, which lists them one by one', () => {
    const setup = readFileSync(new URL('../app/scripts/setup.nsi', import.meta.url), 'utf8');
    for (const f of readdirSync(new URL('../web/control/', import.meta.url))) {
      expect(setup).toContain(`File "\${PAYLOAD}\\web\\control\\${f}"`);
      expect(setup).toContain(`Delete "$INSTDIR\\web\\control\\${f}"`);
    }
  });
});
