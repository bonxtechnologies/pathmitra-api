/**
 * Quick structural check of infra/api-stack.yaml without extra tools:
 * every !Ref / !GetAtt / ${Name} points at a declared parameter, resource or !Sub variable,
 * and every Condition used is declared. Run cfn-lint for full validation before deploying.
 *
 *   node scripts/check-template-refs.js
 */
const fs = require('fs');
const path = require('path');

const file = path.join(__dirname, '..', 'infra', 'api-stack.yaml');
const lines = fs.readFileSync(file, 'utf8').split('\n');

function topKeys(section) {
  const start = lines.findIndex((l) => l === `${section}:`);
  if (start < 0) return new Set();
  const keys = new Set();
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\S/.test(lines[i])) break;
    const m = lines[i].match(/^ {2}([A-Za-z0-9]+):/);
    if (m) keys.add(m[1]);
  }
  return keys;
}

const params = topKeys('Parameters');
const resources = topKeys('Resources');
const conditions = topKeys('Conditions');
const subVars = new Set(['DbPoolHost', 'DbReadHost']);
const text = lines.join('\n');

const used = new Set([
  ...[...text.matchAll(/!Ref (\w+)/g)].map((m) => m[1]),
  ...[...text.matchAll(/!GetAtt (\w+)\./g)].map((m) => m[1]),
  ...[...text.matchAll(/\$\{(\w+)(?:\.[\w.]+)?\}/g)].map((m) => m[1]),
]);
const missing = [...used].filter((n) => !params.has(n) && !resources.has(n) && !subVars.has(n) && n !== 'AWS');

const condUsed = new Set([
  ...[...text.matchAll(/Condition: (\w+)/g)].map((m) => m[1]),
  ...[...text.matchAll(/!If \[(\w+),/g)].map((m) => m[1]),
]);
const condMissing = [...condUsed].filter((c) => !conditions.has(c));

const tabs = lines.filter((l) => l.includes('\t')).length;

console.log(`parameters ${params.size} · resources ${resources.size} · conditions ${conditions.size}`);
if (missing.length) console.log('UNKNOWN references:', missing.join(', '));
if (condMissing.length) console.log('UNKNOWN conditions:', condMissing.join(', '));
if (tabs) console.log(`tab characters on ${tabs} line(s)`);
if (missing.length || condMissing.length || tabs) process.exit(1);
console.log('references OK');
