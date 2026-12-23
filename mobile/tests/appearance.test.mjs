import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { color } from '../src/colors.ts';

function luminance(hex) {
  const channels = hex
    .slice(1)
    .match(/../g)
    .map((part) => {
      const value = parseInt(part, 16) / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

test('small labels, links and message text stay readable on their backgrounds', () => {
  const pairs = {
    paper: ['ink', 'muted', 'accent', 'rose', 'green', 'warning', 'danger'],
    panel: ['ink', 'muted', 'accent', 'rose'],
    sidebar: ['ink', 'muted', 'accent'],
    bubble: ['ink', 'muted', 'rose'],
    tint: ['ink', 'accent', 'rose'],
    primary: ['panel'],
  };
  for (const [surface, labels] of Object.entries(pairs)) {
    for (const label of labels) {
      const a = luminance(color[label]);
      const b = luminance(color[surface]);
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      assert.ok(ratio >= 4.5, `${label} on ${surface}: ${ratio.toFixed(2)}`);
    }
  }
});

test('Expo uses a square RGB app icon and a separate Android foreground', () => {
  const config = new URL('../app.json', import.meta.url);
  const { expo } = JSON.parse(readFileSync(config, 'utf8'));
  const foreground = expo.android.adaptiveIcon.foregroundImage;
  assert.notEqual(foreground, expo.icon);
  for (const asset of [expo.icon, foreground]) {
    const png = readFileSync(new URL(asset, config));
    assert.equal(png.toString('ascii', 1, 4), 'PNG');
    assert.equal(png.readUInt32BE(16), png.readUInt32BE(20));
    if (asset === expo.icon) {
      assert.equal(png.readUInt32BE(16), 1024);
      assert.equal(png[25], 2, 'iOS requires an opaque RGB icon');
    }
  }
});
