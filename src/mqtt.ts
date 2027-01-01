import mqtt, { type MqttClient } from 'mqtt';

/** Latest readings. A key that is absent leaves the previous value as it is. */
export type Readings = {
  power_w?: number | null;
  current_r_a?: number | null;
  current_t_a?: number | null;
  energy_import_kwh?: number | null;
  energy_export_kwh?: number | null;
};

export type MqttConfig = {
  url: string;
  username?: string | undefined;
  password?: string | undefined;
  topicPrefix: string;
  discoveryPrefix: string;
  /** Home Assistant marks the values unavailable when none arrives for this long. */
  expireAfterSeconds: number;
};

/**
 * Entity IDs deliberately do not end in "_power" or "_energy", so that broad globs
 * such as sensor.*_power in Home Assistant's Prometheus filter do not export the
 * same readings a second time.
 */
const SENSORS: Record<string, { key: keyof Readings; options: Record<string, unknown> }> = {
  power_instantaneous: {
    key: 'power_w',
    options: {
      name: '瞬時電力',
      device_class: 'power',
      state_class: 'measurement',
      unit_of_measurement: 'W',
    },
  },
  current_r: {
    key: 'current_r_a',
    options: {
      name: 'R相電流',
      device_class: 'current',
      state_class: 'measurement',
      unit_of_measurement: 'A',
    },
  },
  current_t: {
    key: 'current_t_a',
    options: {
      name: 'T相電流',
      device_class: 'current',
      state_class: 'measurement',
      unit_of_measurement: 'A',
    },
  },
  energy_import: {
    key: 'energy_import_kwh',
    options: {
      name: '積算電力量（買電）',
      device_class: 'energy',
      state_class: 'total_increasing',
      unit_of_measurement: 'kWh',
    },
  },
  energy_export: {
    key: 'energy_export_kwh',
    options: {
      name: '積算電力量（売電）',
      device_class: 'energy',
      state_class: 'total_increasing',
      unit_of_measurement: 'kWh',
      enabled_by_default: false,
    },
  },
};

const stateTopic = (config: MqttConfig): string => `${config.topicPrefix}/state`;
const statusTopic = (config: MqttConfig): string => `${config.topicPrefix}/status`;

/** Home Assistant device discovery: one retained message describes every sensor. */
export function discoveryMessage(config: MqttConfig): { topic: string; payload: string } {
  const components = Object.fromEntries(
    Object.entries(SENSORS).map(([id, { key, options }]) => [
      id,
      {
        platform: 'sensor',
        unique_id: `b_route_${id}`,
        default_entity_id: `sensor.b_route_${id}`,
        // A missing reading renders as "None", which Home Assistant shows as unknown.
        value_template: `{{ value_json.${key} }}`,
        expire_after: config.expireAfterSeconds,
        ...options,
      },
    ]),
  );

  return {
    topic: `${config.discoveryPrefix}/device/b_route/config`,
    payload: JSON.stringify({
      device: { identifiers: ['b_route'], name: 'スマートメーター' },
      origin: {
        name: 'b-route-exporter',
        support_url: 'https://github.com/moons-14/b-route-exporter',
      },
      state_topic: stateTopic(config),
      availability_topic: statusTopic(config),
      components,
    }),
  };
}

/**
 * Publishes the readings to an MQTT broker. It is best effort: the broker being
 * down never delays or stops the metrics, and readings taken meanwhile are dropped.
 */
export class MqttPublisher {
  private readonly config: MqttConfig;
  private readonly client: MqttClient;
  private readings: Readings = {};
  private online = false;
  private lastError = '';

  constructor(config: MqttConfig) {
    this.config = config;
    this.client = mqtt.connect(config.url, {
      ...(config.username ? { username: config.username } : {}),
      ...(config.password ? { password: config.password } : {}),
      reconnectPeriod: 10_000,
      // Wrong credentials are retried too: the user may be added to the broker later.
      reconnectOnConnackError: true,
      queueQoSZero: false,
      // The broker sends this when the exporter disappears without saying goodbye.
      will: { topic: statusTopic(config), payload: Buffer.from('offline'), qos: 1, retain: true },
    });

    this.client.on('connect', () => {
      this.lastError = '';
      console.log('[mqtt] connected');
      const { topic, payload } = discoveryMessage(config);
      this.send(topic, payload, true);
      this.sendStatus();
    });
    this.client.on('error', (error) => this.logError(error));
  }

  public publish(readings: Readings): void {
    this.readings = { ...this.readings, ...readings };
    this.send(stateTopic(this.config), JSON.stringify(this.readings), false);
    if (!this.online) {
      this.online = true;
      this.sendStatus();
    }
  }

  /** The meter cannot be read at the moment. */
  public setOffline(): void {
    if (!this.online) return;
    this.online = false;
    this.sendStatus();
  }

  private sendStatus(): void {
    this.send(statusTopic(this.config), this.online ? 'online' : 'offline', true);
  }

  private send(topic: string, payload: string, retain: boolean): void {
    if (!this.client.connected) return; // Status and discovery are sent again on connect.
    this.client.publish(topic, payload, { qos: 0, retain }, (error) => {
      if (error) this.logError(error);
    });
  }

  /** Reconnecting repeats the same error every few seconds, so it is logged once. */
  private logError(error: Error): void {
    const message = error.message || (error as NodeJS.ErrnoException).code || error.name;
    if (message === this.lastError) return;
    this.lastError = message;
    console.error(`[mqtt] ${message}`);
  }
}
