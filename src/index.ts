import http from 'node:http';
import process from 'node:process';
import { performance } from 'node:perf_hooks';
import Wisunrb from 'node-wisunrb';
import * as prom from 'prom-client';
import {
  ENERGY_EPCS,
  EPC,
  INSTANTANEOUS_EPCS,
  getProperties,
  parseCurrent,
  parseEffectiveDigits,
  parseEnergy,
  parseEnergyScale,
  parsePower,
  parseSnapshot30Min,
  type EnergyScale,
  type Snapshot30Min,
} from './meter.js';
import { MqttPublisher } from './mqtt.js';

type SerialState = 'connecting' | 'connected' | 'disconnecting' | 'disconnected';
type ErrorStage = 'connect' | 'poll' | 'disconnect';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function positiveIntEnv(name: string, defaultValue: number): number {
  const raw = process.env[name];
  if (!raw) return defaultValue;

  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Environment variable ${name} must be a positive integer`);
  }
  return value;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function labelValue(value: unknown): string {
  return value == null ? '' : String(value);
}

/**
 * prom-client always exposes an unlabeled Gauge, starting at 0 and returning to
 * 0 after reset(). A meter reading must not look like a real 0 before it is read
 * or after it is cleared, so this Gauge exposes no sample until set() is called
 * through setPresent(), and again after clear().
 */
class OptionalGauge extends prom.Gauge {
  private present = false;

  public setPresent(value: number): void {
    this.set(value);
    this.present = true;
  }

  public clear(): void {
    this.present = false;
    this.reset();
  }

  public override async get(): Promise<prom.MetricObjectWithValues<prom.MetricValue<string>>> {
    const metric = await super.get();
    return this.present ? metric : { ...metric, values: [] };
  }
}

type ExporterConfig = {
  path: string;
  id: string;
  password: string;
  pollIntervalMs: number;
  energyPollIntervalMs: number;
  slowPollIntervalMs: number;
  reconnectDelayMs: number;
};

class WisunrbExporter {
  private readonly config: ExporterConfig;
  public readonly registry: prom.Registry;
  private readonly wisunrb: Wisunrb;
  private readonly mqtt: MqttPublisher | null;
  private connected = false;
  private running = false;
  private lastEnergyPollAt = -Infinity;
  private lastSlowPollAt = -Infinity;
  private energyScale: EnergyScale | null = null;
  private latestEffectiveDigits: number | null = null;

  private readonly lastFixedSnapshot: {
    normal: { timestampMs: number | null; cumulativeKwh: number | null };
    reverse: { timestampMs: number | null; cumulativeKwh: number | null };
  } = {
    normal: { timestampMs: null, cumulativeKwh: null },
    reverse: { timestampMs: null, cumulativeKwh: null },
  };

  private readonly metrics: ReturnType<WisunrbExporter['createMetrics']>;

  constructor(config: ExporterConfig, mqtt: MqttPublisher | null) {
    this.config = config;
    this.mqtt = mqtt;
    this.registry = new prom.Registry();

    this.wisunrb = new Wisunrb({
      path: config.path,
      id: config.id,
      password: config.password,
    });

    this.metrics = this.createMetrics();
    this.bindEvents();
  }

  private createMetrics() {
    return {
      exporterUp: new prom.Gauge({
        name: 'wisunrb_exporter_up',
        help: '1 when the exporter process is up',
        registers: [this.registry],
      }),

      meterConnected: new prom.Gauge({
        name: 'wisunrb_meter_connected',
        help: '1 when the smart meter is connected',
        registers: [this.registry],
      }),

      lastSuccessfulPollTimestamp: new prom.Gauge({
        name: 'wisunrb_last_successful_poll_timestamp_seconds',
        help: 'Unix timestamp of the last successful poll',
        registers: [this.registry],
      }),

      pollDurationSeconds: new prom.Histogram({
        name: 'wisunrb_poll_duration_seconds',
        help: 'Duration of one polling cycle',
        buckets: [0.1, 0.3, 0.5, 1, 2, 3, 4, 5, 7.5, 10, 15, 30, 60],
        registers: [this.registry],
      }),

      errorsTotal: new prom.Counter<'stage'>({
        name: 'wisunrb_errors_total',
        help: 'Exporter errors by stage',
        labelNames: ['stage'],
        registers: [this.registry],
      }),

      reconnectsTotal: new prom.Counter({
        name: 'wisunrb_reconnects_total',
        help: 'Reconnect attempts after failures',
        registers: [this.registry],
      }),

      serialStateInfo: new prom.Gauge<'state'>({
        name: 'wisunrb_serial_state_info',
        help: 'Current serial state exposed as an info-style metric',
        labelNames: ['state'],
        registers: [this.registry],
      }),

      deviceInfo: new prom.Gauge<
        | 'meter_id'
        | 'protocol'
        | 'manufacturer_code'
        | 'manufacturer_name_ja'
        | 'manufacturer_name_en'
        | 'product_code'
        | 'serial_number'
        | 'dongle_version'
        | 'srcmac'
        | 'srcaddr'
        | 'dstmac'
        | 'dstaddr'
        | 'channel'
        | 'page'
        | 'panid'
        | 'pairid'
      >({
        name: 'wisunrb_device_info',
        help: 'Smart meter and Wi-SUN network info exposed as labels',
        labelNames: [
          'meter_id',
          'protocol',
          'manufacturer_code',
          'manufacturer_name_ja',
          'manufacturer_name_en',
          'product_code',
          'serial_number',
          'dongle_version',
          'srcmac',
          'srcaddr',
          'dstmac',
          'dstaddr',
          'channel',
          'page',
          'panid',
          'pairid',
        ],
        registers: [this.registry],
      }),

      instantaneousPowerWatts: new OptionalGauge({
        name: 'wisunrb_instantaneous_power_watts',
        help: 'Instantaneous electric power in watts',
        registers: [this.registry],
      }),

      instantaneousCurrentAmperes: new prom.Gauge<'phase'>({
        name: 'wisunrb_instantaneous_current_amperes',
        help: 'Instantaneous current in amperes by phase',
        labelNames: ['phase'],
        registers: [this.registry],
      }),

      cumulativeEnergyKwh: new prom.Gauge<'direction'>({
        name: 'wisunrb_cumulative_energy_kwh',
        help: 'Cumulative electric energy in kWh by direction',
        labelNames: ['direction'],
        registers: [this.registry],
      }),

      effectiveDigits: new OptionalGauge({
        name: 'wisunrb_cumulative_energy_effective_digits',
        help: 'Effective digits of cumulative electric energy',
        registers: [this.registry],
      }),

      cumulativeEnergy30MinKwh: new prom.Gauge<'direction'>({
        name: 'wisunrb_cumulative_energy_30min_kwh',
        help: 'Latest fixed 30-minute cumulative electric energy snapshot in kWh',
        labelNames: ['direction'],
        registers: [this.registry],
      }),

      cumulativeEnergy30MinTimestampSeconds: new prom.Gauge<'direction'>({
        name: 'wisunrb_cumulative_energy_30min_timestamp_seconds',
        help: 'Timestamp of the latest fixed 30-minute snapshot',
        labelNames: ['direction'],
        registers: [this.registry],
      }),

      last30MinEnergyKwh: new prom.Gauge<'direction'>({
        name: 'wisunrb_last_30min_energy_kwh',
        help: 'Energy used during the latest completed 30-minute interval in kWh',
        labelNames: ['direction'],
        registers: [this.registry],
      }),

      last30MinEnergyTimestampSeconds: new prom.Gauge<'direction'>({
        name: 'wisunrb_last_30min_energy_timestamp_seconds',
        help: 'End timestamp of the latest completed 30-minute interval',
        labelNames: ['direction'],
        registers: [this.registry],
      }),

      echonetPacketsTotal: new prom.Counter<'direction' | 'esv'>({
        name: 'wisunrb_echonet_packets_total',
        help: 'Observed ECHONET Lite packets by direction and ESV',
        labelNames: ['direction', 'esv'],
        registers: [this.registry],
      }),
    };
  }

  private bindEvents(): void {
    this.wisunrb.on('serial-state', ({ state }: { state: SerialState }) => {
      this.connected = state === 'connected';
      this.metrics.meterConnected.set(this.connected ? 1 : 0);
      if (!this.connected) {
        this.clearInstantaneousReadings();
      }

      for (const knownState of [
        'connecting',
        'connected',
        'disconnecting',
        'disconnected',
      ] as const) {
        try {
          this.metrics.serialStateInfo.remove(knownState);
        } catch {
          // ignore missing label sets
        }
      }

      this.metrics.serialStateInfo.labels(state).set(1);
    });

    this.wisunrb.on('echonet-data', (packet: { seoj?: string; esv?: string } | undefined) => {
      const direction = packet?.seoj === '05FF01' ? 'tx' : 'rx';
      const esv = labelValue(packet?.esv);
      this.metrics.echonetPacketsTotal.labels(direction, esv).inc();
    });
  }

  public start(): void {
    this.running = true;
    this.metrics.exporterUp.set(1);
    void this.runLoop();
  }

  private async runLoop(): Promise<void> {
    while (this.running) {
      const startedAt = performance.now();

      try {
        await this.ensureConnected();
      } catch (error) {
        await this.handleFailure('connect', error);
        this.metrics.pollDurationSeconds.observe((performance.now() - startedAt) / 1000);
        await sleep(this.config.pollIntervalMs);
        continue;
      }

      try {
        await this.pollReadings(startedAt);
        this.metrics.lastSuccessfulPollTimestamp.set(Date.now() / 1000);

        if (startedAt - this.lastSlowPollAt >= this.config.slowPollIntervalMs) {
          await this.pollSlowMetrics();
          this.lastSlowPollAt = startedAt;
        }
      } catch (error) {
        await this.handleFailure('poll', error);
      } finally {
        this.metrics.pollDurationSeconds.observe((performance.now() - startedAt) / 1000);
      }

      // Measured from the start of the cycle. A cycle that overran starts the next one at once.
      await sleep(Math.max(0, startedAt + this.config.pollIntervalMs - performance.now()));
    }
  }

  private async ensureConnected(): Promise<void> {
    if (this.connected && this.wisunrb.state === 'connected') {
      return;
    }

    await this.wisunrb.connect();
    this.connected = true;
    this.lastSlowPollAt = -Infinity; // The channel and PAN may have changed.
    this.metrics.meterConnected.set(1);
  }

  private async handleFailure(stage: Exclude<ErrorStage, 'disconnect'>, error: unknown): Promise<void> {
    this.metrics.errorsTotal.labels(stage).inc();
    this.metrics.reconnectsTotal.inc();
    this.metrics.meterConnected.set(0);
    this.connected = false;
    this.clearInstantaneousReadings();

    console.error(`[wisunrb] ${stage} failed, reconnecting:`, error);

    try {
      await this.wisunrb.disconnect();
    } catch (disconnectError) {
      this.metrics.errorsTotal.labels('disconnect').inc();
      console.error('[wisunrb] disconnect after failure also failed:', disconnectError);
    }

    await sleep(this.config.reconnectDelayMs);
  }

  /**
   * Each request takes a few seconds over Wi-SUN, so one cycle sends only one:
   * power and current every time, with the energy readings added when they are due.
   */
  private async pollReadings(startedAt: number): Promise<void> {
    const scale = this.energyScale ?? (await this.readEnergyScale());
    const energyDue = startedAt - this.lastEnergyPollAt >= this.config.energyPollIntervalMs;

    const properties = await getProperties(
      this.wisunrb,
      energyDue ? [...INSTANTANEOUS_EPCS, ...ENERGY_EPCS] : INSTANTANEOUS_EPCS,
    );

    const power = parsePower(properties);
    const currents = parseCurrent(properties);
    this.setOptionalGauge(this.metrics.instantaneousPowerWatts, power);
    this.setLabeledOptionalGauge(this.metrics.instantaneousCurrentAmperes, ['r'], currents.r);
    this.setLabeledOptionalGauge(this.metrics.instantaneousCurrentAmperes, ['t'], currents.t);

    const readings = { power_w: power, current_r_a: currents.r, current_t_a: currents.t };

    if (!energyDue) {
      this.mqtt?.publish(readings);
      return;
    }

    const energy = this.metrics.cumulativeEnergyKwh;
    const energyNormal = parseEnergy(properties, EPC.energyNormal, scale);
    const energyReverse = parseEnergy(properties, EPC.energyReverse, scale);
    this.setLabeledOptionalGauge(energy, ['normal'], energyNormal);
    this.setLabeledOptionalGauge(energy, ['reverse'], energyReverse);
    this.mqtt?.publish({
      ...readings,
      energy_import_kwh: energyNormal,
      energy_export_kwh: energyReverse,
    });
    this.apply30MinSnapshot('normal', parseSnapshot30Min(properties, EPC.energy30MinNormal, scale));
    this.apply30MinSnapshot('reverse', parseSnapshot30Min(properties, EPC.energy30MinReverse, scale));
    this.lastEnergyPollAt = startedAt;
  }

  /** Fixed properties of the meter, read once per process. */
  private async readEnergyScale(): Promise<EnergyScale> {
    const properties = await getProperties(this.wisunrb, [
      EPC.coefficient,
      EPC.effectiveDigits,
      EPC.energyUnit,
    ]);
    this.latestEffectiveDigits = parseEffectiveDigits(properties);
    this.setOptionalGauge(this.metrics.effectiveDigits, this.latestEffectiveDigits);
    this.energyScale = parseEnergyScale(properties);
    return this.energyScale;
  }

  /**
   * Instantaneous power and current describe the present moment, so their last
   * reading must not outlive the connection. Cumulative energy and the 30-minute
   * snapshots stay: they remain true after a disconnect and carry their own
   * timestamps.
   */
  private clearInstantaneousReadings(): void {
    this.metrics.instantaneousPowerWatts.clear();
    this.metrics.instantaneousCurrentAmperes.reset();
    this.mqtt?.setOffline();
  }

  private async pollSlowMetrics(): Promise<void> {
    const info = await this.wisunrb.getDeviceInfo();
    const netinfo = this.wisunrb.netinfo ?? {};

    this.metrics.deviceInfo.reset();
    this.metrics.deviceInfo
      .labels(
        labelValue(info?.id),
        labelValue(info?.protocol),
        labelValue(info?.manufacturer?.code),
        labelValue(info?.manufacturer?.descriptions?.ja),
        labelValue(info?.manufacturer?.descriptions?.en),
        labelValue(info?.productCode),
        labelValue(info?.serialNumber),
        labelValue(this.wisunrb.version),
        labelValue(netinfo.srcmac),
        labelValue(netinfo.srcaddr),
        labelValue(netinfo.dstmac),
        labelValue(netinfo.dstaddr),
        labelValue(netinfo.channel),
        labelValue(netinfo.page),
        labelValue(netinfo.panid),
        labelValue(netinfo.pairid),
      )
      .set(1);
  }

  private apply30MinSnapshot(
    direction: 'normal' | 'reverse',
    snapshot: Snapshot30Min | null,
  ): void {
    this.setLabeledOptionalGauge(
      this.metrics.cumulativeEnergy30MinKwh,
      [direction],
      snapshot?.electricEnergy,
    );

    const currentTimestampMs = snapshot?.dateAndTime ? Date.parse(snapshot.dateAndTime) : null;
    const currentTimestampSeconds = currentTimestampMs == null ? null : currentTimestampMs / 1000;

    this.setLabeledOptionalGauge(
      this.metrics.cumulativeEnergy30MinTimestampSeconds,
      [direction],
      currentTimestampSeconds,
    );

    const currentCumulativeKwh = snapshot?.electricEnergy ?? null;
    const previous = this.lastFixedSnapshot[direction];

    if (
      currentTimestampMs != null &&
      currentCumulativeKwh != null &&
      previous.timestampMs != null &&
      previous.cumulativeKwh != null &&
      currentTimestampMs !== previous.timestampMs
    ) {
      const delta = this.computeCumulativeDelta(currentCumulativeKwh, previous.cumulativeKwh);

      this.setLabeledOptionalGauge(this.metrics.last30MinEnergyKwh, [direction], delta);
      this.setLabeledOptionalGauge(
        this.metrics.last30MinEnergyTimestampSeconds,
        [direction],
        currentTimestampMs / 1000,
      );
    }

    if (currentTimestampMs != null && currentCumulativeKwh != null) {
      this.lastFixedSnapshot[direction] = {
        timestampMs: currentTimestampMs,
        cumulativeKwh: currentCumulativeKwh,
      };
    }
  }

  private computeCumulativeDelta(
    current: number | null | undefined,
    previous: number | null | undefined,
  ): number | null {
    if (current == null || previous == null) {
      return null;
    }

    const delta = current - previous;
    if (delta >= 0) {
      return delta;
    }

    if (this.latestEffectiveDigits == null) {
      return null;
    }

    const rollover = 10 ** this.latestEffectiveDigits;
    return current + rollover - previous;
  }

  private setOptionalGauge(metric: OptionalGauge, value: number | null | undefined): void {
    if (value == null || Number.isNaN(value)) {
      metric.clear();
      return;
    }
    metric.setPresent(value);
  }

  private setLabeledOptionalGauge(
    metric: prom.Gauge<string>,
    labels: string[],
    value: number | null | undefined,
  ): void {
    if (value == null || Number.isNaN(value)) {
      try {
        metric.remove(...labels);
      } catch {
        // ignore missing label sets
      }
      return;
    }
    metric.labels(...labels).set(value);
  }
}

const config: ExporterConfig = {
  path: requiredEnv('WISUNRB_PATH'),
  id: requiredEnv('WISUNRB_ID'),
  password: requiredEnv('WISUNRB_PASSWORD'),
  pollIntervalMs: positiveIntEnv('POLL_INTERVAL_MS', 15_000),
  energyPollIntervalMs: positiveIntEnv('ENERGY_POLL_INTERVAL_MS', 60_000),
  slowPollIntervalMs: positiveIntEnv('SLOW_POLL_INTERVAL_MS', 1_800_000),
  reconnectDelayMs: positiveIntEnv('RECONNECT_DELAY_MS', 5_000),
};

const port = positiveIntEnv('PORT', 9467);

// Optional. An empty MQTT_URL leaves publishing off.
const mqttUrl = process.env['MQTT_URL'];
const mqttPublisher = mqttUrl
  ? new MqttPublisher({
      url: mqttUrl,
      username: process.env['MQTT_USERNAME'],
      password: process.env['MQTT_PASSWORD'],
      topicPrefix: process.env['MQTT_TOPIC_PREFIX'] || 'b-route',
      discoveryPrefix: process.env['MQTT_DISCOVERY_PREFIX'] || 'homeassistant',
      // Reading the device information delays the next reading by up to 20 seconds.
      expireAfterSeconds: Math.max(60, Math.ceil((config.pollIntervalMs * 4) / 1000)),
    })
  : null;

const exporter = new WisunrbExporter(config, mqttPublisher);
exporter.start();

const server = http.createServer(async (req, res) => {
  try {
    if (req.url === '/metrics') {
      res.writeHead(200, { 'Content-Type': exporter.registry.contentType });
      res.end(await exporter.registry.metrics());
      return;
    }

    if (req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  } catch (error) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(error instanceof Error ? (error.stack ?? error.message) : String(error));
  }
});

server.listen(port, () => {
  console.log(`wisunrb exporter listening on :${port}`);
});