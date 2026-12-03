import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  deploymentName,
  detectedCapabilities,
  capabilityOverrides,
} from '../src/deployment-form.ts';
import type { Artifact, CapabilityPreview } from '../src/types/index.ts';

const artifact: Artifact = {
  id: 'm',
  name: 'Bonsai Vision.gguf',
  revision: 1,
  format: 'gguf',
  metadata: { 'general.name': 'Hf' },
  repo: 'owner/Bonsai-Vision',
  discovered_capabilities: {
    input: ['text', 'image'],
    tools: true,
    reasoning: true,
  },
};
test('ignores generic GGUF names and de-duplicates the display name', () => {
  assert.equal(
    deploymentName(artifact, ['bonsai vision']),
    'Bonsai Vision (2)',
  );
  assert.equal(
    deploymentName({ ...artifact, name: 'hf' }, []),
    'Bonsai-Vision',
  );
});
test('vision needs a projector and a runtime that supports it', () => {
  assert.deepEqual(
    detectedCapabilities(artifact, undefined, false, true).input,
    ['text'],
  );
  assert.deepEqual(
    detectedCapabilities(artifact, undefined, true, false).input,
    ['text'],
  );
  const caps = detectedCapabilities(artifact, undefined, true, true);
  assert.deepEqual(caps, {
    input: ['text', 'image'],
    output: ['text'],
    tools: true,
    reasoning: true,
  });
  const preview: CapabilityPreview = {
    model: {},
    effective: { input_image: { status: 'unsupported', evidence: [] } },
    warnings: [],
    recommendations: [],
  };
  assert.deepEqual(detectedCapabilities(artifact, preview, true, true).input, [
    'text',
  ]);
  assert.deepEqual(capabilityOverrides(caps, { ...caps, tools: false }), {
    tools: false,
  });
});

test('the explicitly downloaded projector enables unknown image support only as a default', () => {
  const unknown = { ...artifact, discovered_capabilities: { input: ['text'] } };
  const negative: CapabilityPreview = {
    model: {},
    effective: { input_image: { status: 'unsupported', evidence: [] } },
    warnings: [],
    recommendations: [],
  };
  assert.deepEqual(
    detectedCapabilities(unknown, undefined, true, true, true).input,
    ['text', 'image'],
  );
  assert.deepEqual(detectedCapabilities(unknown, undefined, true, true).input, [
    'text',
  ]);
  assert.deepEqual(
    detectedCapabilities(unknown, undefined, false, true, true).input,
    ['text'],
  );
  assert.deepEqual(
    detectedCapabilities(unknown, undefined, true, false, true).input,
    ['text'],
  );
  assert.deepEqual(
    detectedCapabilities(unknown, negative, true, true, true).input,
    ['text'],
  );
});
