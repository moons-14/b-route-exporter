# Wi-SUN B-route Prometheus Exporter

A small Prometheus exporter for Japanese smart meters using [`node-wisunrb`](https://github.com/futomi/node-wisunrb).

It connects to the meter on startup, keeps polling key values, and automatically reconnects if communication fails.

## What it exposes

The exporter serves Prometheus metrics over HTTP.

Main metrics include:

- `wisunrb_exporter_up`  
  Whether the exporter process is running.

- `wisunrb_meter_connected`  
  Whether the smart meter is currently connected.

- `wisunrb_last_successful_poll_timestamp_seconds`  
  Unix timestamp of the last successful polling cycle.

- `wisunrb_poll_duration_seconds`  
  Histogram of polling duration.

- `wisunrb_errors_total`  
  Error counter by stage.

- `wisunrb_reconnects_total`  
  Number of reconnect attempts.

- `wisunrb_serial_state_info`  
  Current serial connection state.

- `wisunrb_device_info`  
  Meter and Wi-SUN network information exposed as labels.

- `wisunrb_instantaneous_power_watts`  
  Instantaneous power consumption in watts.

- `wisunrb_instantaneous_current_amperes{phase="r|t"}`  
  Instantaneous current by phase.

- `wisunrb_cumulative_energy_kwh{direction="normal|reverse"}`  
  Cumulative imported / exported energy in kWh.

- `wisunrb_cumulative_energy_effective_digits`  
  Effective digit count of cumulative energy.

- `wisunrb_cumulative_energy_30min_kwh{direction="normal|reverse"}`  
  Latest fixed 30-minute cumulative energy snapshot.

- `wisunrb_cumulative_energy_30min_timestamp_seconds{direction="normal|reverse"}`  
  Timestamp of the latest fixed 30-minute snapshot.

- `wisunrb_last_30min_energy_kwh{direction="normal|reverse"}`  
  Energy used during the latest completed 30-minute interval.

- `wisunrb_last_30min_energy_timestamp_seconds{direction="normal|reverse"}`  
  End timestamp of the latest completed 30-minute interval.

- `wisunrb_echonet_packets_total{direction,esv}`  
  ECHONET Lite packet counters for debugging.

## Endpoints

- `/metrics`  
  Prometheus metrics endpoint.

- `/healthz`  
  Simple health check endpoint.

## Example response

A successful `/metrics` response looks like this:

```text
# HELP wisunrb_meter_connected 1 when the smart meter is connected
# TYPE wisunrb_meter_connected gauge
wisunrb_meter_connected 1

# HELP wisunrb_instantaneous_power_watts Instantaneous electric power in watts
# TYPE wisunrb_instantaneous_power_watts gauge
wisunrb_instantaneous_power_watts 1136

# HELP wisunrb_last_30min_energy_kwh Energy used during the latest completed 30-minute interval in kWh
# TYPE wisunrb_last_30min_energy_kwh gauge
wisunrb_last_30min_energy_kwh{direction="normal"} 0.6
````

This means, for example:

* the exporter is connected to the meter,
* current power usage is `1136 W`,
* the latest completed 30-minute interval used `0.6 kWh`.

## Requirements

You need:

* a supported Wi-SUN USB dongle,
* a valid B-route ID,
* a valid B-route password,
* access to the serial device from the container, such as `/dev/ttyUSB0`.

## Docker Compose

Example `docker-compose.yml`:

```yaml
services:
  wisunrb-exporter:
    image: ghcr.io/moons-14/b-route-exporter:latest
    container_name: wisunrb-exporter
    restart: unless-stopped

    devices:
      - /dev/ttyUSB0:/dev/ttyUSB0

    ports:
      - "9467:9467"

    environment:
      TZ: Asia/Tokyo
      WISUNRB_PATH: /dev/ttyUSB0
      WISUNRB_ID: "YOUR_B_ROUTE_ID"
      WISUNRB_PASSWORD: "YOUR_B_ROUTE_PASSWORD"
      PORT: "9467"
      POLL_INTERVAL_MS: "15000"
      ENERGY_POLL_INTERVAL_MS: "60000"
      SLOW_POLL_INTERVAL_MS: "1800000"
      RECONNECT_DELAY_MS: "5000"
```

## How to run

Start the container:

```bash
docker compose up -d
```

Check logs:

```bash
docker compose logs -f
```

Open the metrics endpoint:

```bash
curl http://localhost:9467/metrics
```

Check health:

```bash
curl http://localhost:9467/healthz
```

## Environment variables

### Required

* `WISUNRB_PATH`
  Serial device path inside the container. Usually `/dev/ttyUSB0`.

* `WISUNRB_ID`
  Your B-route ID.

* `WISUNRB_PASSWORD`
  Your B-route password.

### Optional

* `TZ`
  Time zone. Recommended: `Asia/Tokyo`.

* `PORT`
  HTTP listen port. Default: `9467`.

* `POLL_INTERVAL_MS`
  Interval between the starts of two readings of the instantaneous power and current. Default: `15000`.
  Both come from one request, which takes about 3 seconds, so `5000` is a practical lower limit. A reading that takes longer than the interval is followed by the next one at once.

* `ENERGY_POLL_INTERVAL_MS`
  Poll interval for cumulative energy and the 30-minute snapshots. They are added to the request for the instantaneous values when due. Default: `60000`.

* `SLOW_POLL_INTERVAL_MS`
  Poll interval for device information, also read after every connection. It takes several requests, which delay the next reading by 10 to 20 seconds. Default: `1800000`.

* `RECONNECT_DELAY_MS`
  Delay before reconnecting after a failure. Default: `5000`.

### MQTT (Home Assistant)

Set `MQTT_URL` to also publish the readings to an MQTT broker. Home Assistant's MQTT integration then adds a device with the instantaneous power, the current of each phase and the cumulative energy by itself. Nothing is published when `MQTT_URL` is empty.

* `MQTT_URL`
  Broker URL, such as `mqtt://192.0.2.10:1883`. `mqtts://` uses TLS; `mqtt://` sends the password in plain text.

* `MQTT_USERNAME`, `MQTT_PASSWORD`
  Broker credentials.

* `MQTT_TOPIC_PREFIX`
  Default: `b-route`. Readings go to `<prefix>/state` as JSON, and `online` / `offline` to `<prefix>/status`.

* `MQTT_DISCOVERY_PREFIX`
  Discovery prefix of Home Assistant. Default: `homeassistant`.

Publishing is best effort: a broker that is down does not affect the metrics, and readings taken meanwhile are not sent later. The sensors become unavailable when the meter is disconnected, when the exporter stops, or when no reading arrives for 60 seconds (four poll intervals if that is longer).

The entity IDs are `sensor.b_route_power_instantaneous`, `sensor.b_route_current_r`, `sensor.b_route_current_t`, `sensor.b_route_energy_import` and `sensor.b_route_energy_export` (disabled by default).

## Notes

* The exporter connects to the smart meter at startup.
* If value retrieval fails, it disconnects and retries automatically.
* Meter readings have no sample until the meter has actually been read, so a `0` is always a real reading. When the meter is disconnected, `wisunrb_instantaneous_power_watts` and `wisunrb_instantaneous_current_amperes` are removed until the next reading; cumulative energy and the 30-minute snapshots keep their last values.
* If the meter leaves values out of a combined response, they are requested again one by one, which makes the cycle longer. `wisunrb_poll_duration_seconds` shows it.
* `wisunrb_last_30min_energy_kwh` is only available after the exporter has observed at least two different 30-minute fixed snapshots.
* The 30-minute energy metric cannot be made shorter than 30 minutes, because it is derived from the meter’s fixed 30-minute snapshot values.
* Instantaneous power can be polled more frequently, but very aggressive polling may reduce stability depending on radio conditions.

## Troubleshooting

If you see errors like:

```text
No low-voltage smart electric energy meter was found.
```

check the following:

* B-route ID and password are correct,
* the USB dongle is correctly attached,
* the serial device path is correct,
* the dongle is close enough to the smart meter,
* the container has access to the device.

## Prometheus scrape example

Example `prometheus.yml` target:

```yaml
scrape_configs:
  - job_name: wisunrb-exporter
    static_configs:
      - targets:
          - 192.168.1.10:9467
```

## Grafana ideas

Useful panels include:

* current power usage from `wisunrb_instantaneous_power_watts`,
* current by phase from `wisunrb_instantaneous_current_amperes`,
* latest completed 30-minute usage from `wisunrb_last_30min_energy_kwh`,
* connection state from `wisunrb_meter_connected`,
* reconnect / error counters from `wisunrb_reconnects_total` and `wisunrb_errors_total`.