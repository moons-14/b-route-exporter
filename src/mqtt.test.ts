import assert from 'node:assert/strict';
import { test } from 'node:test';
import { discoveryMessage } from './mqtt.js';

const { topic, payload } = discoveryMessage({
  url: 'mqtt://broker',
  username: 'user',
  password: 'secret',
  topicPrefix: 'b-route',
  discoveryPrefix: 'homeassistant',
  expireAfterSeconds: 60,
});
const message = JSON.parse(payload);
const components: Array<Record<string, string>> = Object.values(message.components);

test('describes every sensor in one discovery message', () => {
  assert.equal(topic, 'homeassistant/device/b_route/config');
  assert.equal(message.state_topic, 'b-route/state');
  assert.equal(message.availability_topic, 'b-route/status');
  assert.equal(components.length, 5);
  assert.equal(new Set(components.map(({ unique_id }) => unique_id)).size, 5);
  assert.ok(!payload.includes('secret'));
});

test('keeps entity IDs out of the usual Prometheus filter globs', () => {
  for (const { default_entity_id } of components) {
    assert.match(default_entity_id ?? '', /^sensor\.b_route_/);
    assert.doesNotMatch(default_entity_id ?? '', /_(power|energy|current)$/);
  }
});
