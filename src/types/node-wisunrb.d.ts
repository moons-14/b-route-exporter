declare module 'node-wisunrb' {
  import { EventEmitter } from 'node:events';

  export type SerialState = 'connecting' | 'connected' | 'disconnecting' | 'disconnected';

  export interface WisunrbOptions {
    path: string;
    id: string;
    password: string;
  }

  export interface DeviceInfo {
    id?: string;
    protocol?: string;
    manufacturer?: {
      code?: string;
      descriptions?: {
        ja?: string;
        en?: string;
      };
    };
    productCode?: string;
    serialNumber?: string;
  }

  export interface NetInfo {
    srcmac?: string;
    srcaddr?: string;
    dstmac?: string;
    dstaddr?: string;
    channel?: string;
    page?: string;
    panid?: string;
    pairid?: string;
  }

  export interface InstantaneousCurrent {
    rPhase?: number | null;
    tPhase?: number | null;
  }

  export interface CumulativeEnergyAtEvery30Min {
    dateAndTime?: string;
    electricEnergy?: number | null;
  }

  export interface CumulativeEnergyLog1 {
    day?: number;
    electricEnergy?: Array<number | null>;
  }

  export interface CumulativeEnergyLog2Segment {
    normalDirectionElectricEnergy?: number | null;
    reverseDirectionElectricEnergy?: number | null;
  }

  export interface CumulativeEnergyLog2 {
    dateAndTime?: string;
    numberOfCollectionSegments?: number;
    electricEnergy?: CumulativeEnergyLog2Segment[];
  }

  export interface EchonetPacket {
    seoj?: string;
    esv?: string;
    props?: Array<{ epc: string; edt: string }>;
    [key: string]: unknown;
  }

  export default class Wisunrb extends EventEmitter {
    constructor(options: WisunrbOptions);

    state?: string;
    version?: string;
    netinfo?: NetInfo;

    connect(): Promise<void>;
    disconnect(): Promise<void>;
    destroy(): Promise<void>;
    wait(ms: number): Promise<void>;

    sendEchonetLitePacket(packet: { props: Array<{ epc: string }> }): Promise<EchonetPacket>;
    getDeviceInfo(): Promise<DeviceInfo>;
    getInstantaneousElectricPower(): Promise<number | null>;
    getInstantaneousCurrent(): Promise<InstantaneousCurrent>;
    getNormalDirectionCumulativeElectricEnergy(): Promise<number | null>;
    getReverseDirectionCumulativeElectricEnergy(): Promise<number | null>;
    getNumberOfEffectiveDigitsCumulativeElectricEnergy(): Promise<number | null>;

    getNormalDirectionCumulativeElectricEnergyLog1(params?: {
      day?: number;
    }): Promise<CumulativeEnergyLog1>;

    getReverseDirectionCumulativeElectricEnergyLog1(params?: {
      day?: number;
    }): Promise<CumulativeEnergyLog1>;

    getNormalDirectionCumulativeElectricEnergyAtEvery30Min(): Promise<CumulativeEnergyAtEvery30Min>;
    getReverseDirectionCumulativeElectricEnergyAtEvery30Min(): Promise<CumulativeEnergyAtEvery30Min>;

    getCumulativeElectricEnergyLog2(params?: {
      dateAndTime?: string;
      numberOfCollectionSegments?: number;
    }): Promise<CumulativeEnergyLog2>;

    on(event: 'serial-state', listener: (payload: { state: SerialState }) => void): this;
    on(event: 'echonet-data', listener: (packet: EchonetPacket) => void): this;
    on(event: string, listener: (...args: unknown[]) => void): this;
  }
}