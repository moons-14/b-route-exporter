/** ECHONET Lite properties of the low-voltage smart electric energy meter class (0x0288). */
export const EPC = {
  coefficient: 'D3',
  effectiveDigits: 'D7',
  energyNormal: 'E0',
  energyUnit: 'E1',
  energyReverse: 'E3',
  power: 'E7',
  current: 'E8',
  energy30MinNormal: 'EA',
  energy30MinReverse: 'EB',
} as const;

export const INSTANTANEOUS_EPCS: readonly string[] = [EPC.power, EPC.current];
export const ENERGY_EPCS: readonly string[] = [
  EPC.energyNormal,
  EPC.energyReverse,
  EPC.energy30MinNormal,
  EPC.energy30MinReverse,
];

type GetResponse = {
  esv?: string;
  props?: Array<{ epc: string; edt: string }>;
};

export type MeterClient = {
  sendEchonetLitePacket(packet: { props: Array<{ epc: string }> }): Promise<GetResponse>;
};

/** Property values in hexadecimal, keyed by EPC. Properties the meter did not return are absent. */
export type Properties = ReadonlyMap<string, string>;

export type EnergyScale = { coefficient: number; unitCode: number };

export type Snapshot30Min = {
  dateAndTime: string;
  electricEnergy: number | null;
};

async function getOnce(client: MeterClient, epcs: readonly string[]): Promise<Map<string, string>> {
  const response = await client.sendEchonetLitePacket({ props: epcs.map((epc) => ({ epc })) });

  // 72: Get_Res. 52: Get_SNA, where the properties that could not be read are empty.
  if (response.esv !== '72' && response.esv !== '52') {
    throw new Error(`The smart meter returned an error: ESV=0x${response.esv}`);
  }

  const values = new Map<string, string>();
  for (const { epc, edt } of response.props ?? []) {
    if (edt && epcs.includes(epc)) values.set(epc, edt);
  }
  return values;
}

/**
 * Read several properties with a single request. A meter that cannot answer them
 * together leaves some out, so those are requested again one by one.
 */
export async function getProperties(client: MeterClient, epcs: readonly string[]): Promise<Properties> {
  const values = await getOnce(client, epcs);
  if (epcs.length === 1) return values;

  for (const epc of epcs.filter((candidate) => !values.has(candidate))) {
    for (const [key, edt] of await getOnce(client, [epc])) values.set(key, edt);
  }
  return values;
}

function bytes(properties: Properties, epc: string, length: number): Buffer | null {
  const edt = properties.get(epc);
  if (edt == null) return null;

  const buffer = Buffer.from(edt, 'hex');
  if (buffer.length !== length) {
    throw new Error(`Unexpected length of EPC 0x${epc}: ${buffer.length} bytes`);
  }
  return buffer;
}

/** Instantaneous power in watts. Every meter has it, so its absence is a failed read. */
export function parsePower(properties: Properties): number | null {
  const buffer = bytes(properties, EPC.power, 4);
  if (!buffer) throw new Error('The smart meter did not return the instantaneous power');

  const value = buffer.readInt32BE(0);
  return value === 0x7ffffffe ? null : value;
}

export function parseCurrent(properties: Properties): { r: number | null; t: number | null } {
  const buffer = bytes(properties, EPC.current, 4);
  const amperes = (offset: number): number | null => {
    const value = buffer?.readInt16BE(offset) ?? 0x7ffe;
    return value === 0x7ffe ? null : value / 10;
  };
  return { r: amperes(0), t: amperes(2) };
}

export function parseEnergyScale(properties: Properties): EnergyScale {
  const unitCode = bytes(properties, EPC.energyUnit, 1)?.readUInt8(0);
  if (unitCode == null || !(unitCode <= 0x04 || (unitCode >= 0x0a && unitCode <= 0x0d))) {
    throw new Error(`The smart meter returned no valid energy unit: ${unitCode}`);
  }

  // The coefficient is optional, and 1 when the meter does not have it.
  return { coefficient: bytes(properties, EPC.coefficient, 4)?.readUInt32BE(0) ?? 1, unitCode };
}

export function parseEffectiveDigits(properties: Properties): number | null {
  return bytes(properties, EPC.effectiveDigits, 1)?.readUInt8(0) ?? null;
}

function toKwh(raw: number, { coefficient, unitCode }: EnergyScale): number | null {
  if (raw === 0xfffffffe) return null;
  // Divide by a power of ten instead of multiplying by 0.1 to keep the decimals exact.
  return unitCode <= 0x04
    ? (raw * coefficient) / 10 ** unitCode
    : raw * coefficient * 10 ** (unitCode - 0x09);
}

export function parseEnergy(properties: Properties, epc: string, scale: EnergyScale): number | null {
  const buffer = bytes(properties, epc, 4);
  return buffer && toKwh(buffer.readUInt32BE(0), scale);
}

export function parseSnapshot30Min(
  properties: Properties,
  epc: string,
  scale: EnergyScale,
): Snapshot30Min | null {
  const buffer = bytes(properties, epc, 11);
  if (!buffer) return null;

  const two = (offset: number): string => String(buffer.readUInt8(offset)).padStart(2, '0');
  return {
    dateAndTime: `${buffer.readUInt16BE(0)}-${two(2)}-${two(3)}T${two(4)}:${two(5)}:${two(6)}`,
    electricEnergy: toKwh(buffer.readUInt32BE(7), scale),
  };
}
