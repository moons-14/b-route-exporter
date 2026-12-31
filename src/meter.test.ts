import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ENERGY_EPCS,
  EPC,
  INSTANTANEOUS_EPCS,
  getProperties,
  parseCurrent,
  parseEnergy,
  parseEnergyScale,
  parsePower,
  parseSnapshot30Min,
  type MeterClient,
} from './meter.js';

const VALUES: Record<string, string> = {
  D7: '06',
  E0: '0001E240',
  E1: '01',
  E3: 'FFFFFFFE',
  E7: 'FFFFFF38',
  E8: '00557FFE',
  EA: '07EB01010C1E000001E23A',
  EB: '07EB01010C1E00FFFFFFFE',
};

/** Answers at most `limit` properties per request, and Get_SNA for the rest. */
function fakeMeter(limit = Infinity, values = VALUES) {
  const requests: string[][] = [];
  const client: MeterClient = {
    async sendEchonetLitePacket({ props }) {
      requests.push(props.map(({ epc }) => epc));
      const answered = props.map(({ epc }, i) => ({ epc, edt: i < limit ? (values[epc] ?? '') : '' }));
      return { esv: answered.every(({ edt }) => edt) ? '72' : '52', props: answered };
    },
  };
  return { client, requests };
}

test('reads every property with one request', async () => {
  const { client, requests } = fakeMeter();
  const properties = await getProperties(client, [...INSTANTANEOUS_EPCS, ...ENERGY_EPCS]);
  const scale = { coefficient: 1, unitCode: 1 };

  assert.equal(requests.length, 1);
  assert.equal(parsePower(properties), -200);
  assert.deepEqual(parseCurrent(properties), { r: 8.5, t: null });
  assert.equal(parseEnergy(properties, EPC.energyNormal, scale), 12345.6);
  assert.equal(parseEnergy(properties, EPC.energyReverse, scale), null);
  assert.deepEqual(parseSnapshot30Min(properties, EPC.energy30MinNormal, scale), {
    dateAndTime: '2027-01-01T12:30:00',
    electricEnergy: 12345,
  });
  assert.equal(parseSnapshot30Min(properties, EPC.energy30MinReverse, scale)?.electricEnergy, null);
});

test('requests the properties left out of a combined response one by one', async () => {
  const { client, requests } = fakeMeter(1);
  const properties = await getProperties(client, INSTANTANEOUS_EPCS);

  assert.deepEqual(requests, [['E7', 'E8'], ['E8']]);
  assert.equal(parsePower(properties), -200);
  assert.equal(parseCurrent(properties).r, 8.5);
});

test('defaults the coefficient to 1 when the meter does not have it', async () => {
  const { client } = fakeMeter();
  const properties = await getProperties(client, [EPC.coefficient, EPC.energyUnit]);
  assert.deepEqual(parseEnergyScale(properties), { coefficient: 1, unitCode: 1 });
});

test('scales energy units above 1 kWh', () => {
  const properties = new Map([[EPC.energyNormal, '00000005']]);
  assert.equal(parseEnergy(properties, EPC.energyNormal, { coefficient: 2, unitCode: 0x0b }), 1000);
});

test('fails when the power is missing', async () => {
  const { client } = fakeMeter(Infinity, {});
  const properties = await getProperties(client, INSTANTANEOUS_EPCS);
  assert.throws(() => parsePower(properties), /instantaneous power/);
});
