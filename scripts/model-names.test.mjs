import assert from 'node:assert/strict';
import test from 'node:test';
import { modelDisplayName, resolveAgent } from '../src/lib/provenance.ts';

test('known identifiers and formatted labels resolve to the same display name and developer', () => {
  for (const [id, label, developer] of [
    ['gpt-6.2-sol', 'GPT-6.2 Sol', 'OpenAI'],
    ['claude-opus-4-8', 'Claude Opus 4.8', 'Anthropic'],
    ['claude-sonnet-4.6', 'Claude Sonnet 4.6', 'Anthropic'],
    ['GROK-4', 'Grok 4', 'xAI'],
    ['llama-4-maverick', 'Llama 4 Maverick', 'Meta'],
    ['gemini-2.5-flash', 'Gemini 2.5 Flash', 'Google'],
    ['deepseek r1', 'DeepSeek-R1', 'DeepSeek'],
  ]) {
    assert.equal(modelDisplayName(id), label);
    assert.equal(modelDisplayName(label), label);
    assert.equal(resolveAgent(id)?.developer, developer);
  }
});

test('unrecognized IDs, snapshots and custom variants are preserved', () => {
  for (const id of ['MyLab/Sol', 'gpt-4o-2024-08-06', 'grok-4-custom', '__proto__', '']) {
    assert.equal(modelDisplayName(id), id);
    assert.equal(resolveAgent(id), null);
  }
});
