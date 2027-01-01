// Copyright The Prometheus Authors
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0

// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

'use strict';

const Registry = require('../index').Registry;
const globalRegistry = require('../index').register;
const Histogram = require('../index').Histogram;
const Counter = require('../index').Counter;

Date.now = jest.fn(() => 1678654679000);

describe('Exemplars', () => {
	it('should throw when using with Prometheus registry', async () => {
		globalRegistry.setContentType(Registry.PROMETHEUS_CONTENT_TYPE);
		expect(() => {
			const counterInstance = new Counter({
				name: 'counter_exemplar_test',
				help: 'help',
				labelNames: ['method', 'code'],
				enableExemplars: true,
			});
		}).toThrow('Exemplars are supported only on OpenMetrics registries');
	});
	describe.each([['OpenMetrics', Registry.OPENMETRICS_CONTENT_TYPE]])(
		'with %s registry',
		(tag, regType) => {
			beforeEach(() => {
				globalRegistry.setContentType(regType);
			});

			it('should make counter with exemplar', async () => {
				const counterInstance = new Counter({
					name: 'counter_exemplar_test',
					help: 'help',
					labelNames: ['method', 'code'],
					enableExemplars: true,
				});

				counterInstance.inc({
					labels: { method: 'get', code: '200' },
				}); // 1
				counterInstance.inc({
					labels: { method: 'get', code: '200' },
					exemplarLabels: { traceId: 'trace_id_test', spanId: 'span_id_test' },
				});
				const vals = await counterInstance.get();
				expect(vals.values[0].value).toEqual(2);
				expect(vals.values[0].exemplar.value).toEqual(2);
				expect(vals.values[0].exemplar.labelSet.traceId).toEqual(
					'trace_id_test',
				);
			});

			it('should preserve a zero counter value in an exemplar', async () => {
				const registry = new Registry();
				registry.setContentType(Registry.OPENMETRICS_CONTENT_TYPE);
				const counterInstance = new Counter({
					name: 'counter_zero_exemplar_test',
					help: 'help',
					enableExemplars: true,
					registers: [registry],
				});

				counterInstance.inc({
					value: 0,
					exemplarLabels: {
						traceId: 'trace_id_test',
						spanId: 'span_id_test',
					},
				});

				const vals = await counterInstance.get();
				expect(vals.values[0].value).toEqual(0);
				expect(vals.values[0].exemplar.value).toEqual(0);
			});

			it('should make histogram with exemplars on multiple buckets', async () => {
				const histogramInstance = new Histogram({
					name: 'histogram_exemplar_test',
					help: 'test',
					labelNames: ['method', 'code'],
					enableExemplars: true,
				});

				histogramInstance.observe({
					value: 0.007,
					labels: { method: 'get', code: '200' },
					exemplarLabels: {
						traceId: 'trace_id_test_1',
						spanId: 'span_id_test_1',
					},
				});
				histogramInstance.observe({
					value: 0.4,
					labels: { method: 'get', code: '200' },
					exemplarLabels: {
						traceId: 'trace_id_test_2',
						spanId: 'span_id_test_2',
					},
				});
				histogramInstance.observe({
					value: 11,
					labels: { method: 'get', code: '200' },
					exemplarLabels: {
						traceId: 'trace_id_test_3',
						spanId: 'span_id_test_3',
					},
				});

				const vals = (await histogramInstance.get()).values;

				expect(getValuesByLabel(0.005, vals)[0].value).toEqual(0);
				expect(getValuesByLabel(0.005, vals)[0].exemplar).toEqual(null);

				expect(getValuesByLabel(0.5, vals)[0].value).toEqual(2);
				expect(
					getValuesByLabel(0.5, vals)[0].exemplar.labelSet.traceId,
				).toEqual('trace_id_test_2');
				expect(getValuesByLabel(0.5, vals)[0].exemplar.value).toEqual(0.4);

				expect(getValuesByLabel(10, vals)[0].value).toEqual(2);
				expect(getValuesByLabel(10, vals)[0].exemplar).toEqual(null);

				expect(getValuesByLabel('+Inf', vals)[0].value).toEqual(3);
				expect(
					getValuesByLabel('+Inf', vals)[0].exemplar.labelSet.traceId,
				).toEqual('trace_id_test_3');
				expect(getValuesByLabel('+Inf', vals)[0].exemplar.value).toEqual(11);

				expect(await globalRegistry.metrics()).toMatchSnapshot();
			});

			it('should keep -1 bucket and +Inf exemplars separate', async () => {
				const registry = new Registry();
				registry.setContentType(Registry.OPENMETRICS_CONTENT_TYPE);
				const histogramInstance = new Histogram({
					name: 'histogram_negative_one_exemplar_test',
					help: 'test',
					buckets: [-10, -1, 0, 1, 10],
					enableExemplars: true,
					registers: [registry],
				});

				histogramInstance.observe({
					value: -1,
					exemplarLabels: { traceId: 'trace_neg_one' },
				});

				let vals = (await histogramInstance.get()).values;
				expect(getValueByLabel(-1, vals).value).toEqual(1);
				expect(getValueByLabel(-1, vals).exemplar.labelSet.traceId).toEqual(
					'trace_neg_one',
				);
				expect(getValueByLabel(-1, vals).exemplar.value).toEqual(-1);
				expect(getValueByLabel('+Inf', vals).value).toEqual(1);
				expect(getValueByLabel('+Inf', vals).exemplar).toEqual(null);

				histogramInstance.observe({
					value: 100,
					exemplarLabels: { traceId: 'trace_inf' },
				});

				vals = (await histogramInstance.get()).values;
				expect(getValueByLabel(-1, vals).value).toEqual(1);
				expect(getValueByLabel(-1, vals).exemplar.labelSet.traceId).toEqual(
					'trace_neg_one',
				);
				expect(getValueByLabel(-1, vals).exemplar.value).toEqual(-1);
				expect(getValueByLabel('+Inf', vals).value).toEqual(2);
				expect(getValueByLabel('+Inf', vals).exemplar.labelSet.traceId).toEqual(
					'trace_inf',
				);
				expect(getValueByLabel('+Inf', vals).exemplar.value).toEqual(100);
			});

			it('should not attach +Inf exemplar to -1 bucket when observing above all buckets first', async () => {
				const registry = new Registry();
				registry.setContentType(Registry.OPENMETRICS_CONTENT_TYPE);
				const histogramInstance = new Histogram({
					name: 'histogram_negative_one_exemplar_inf_first_test',
					help: 'test',
					buckets: [-10, -1, 0, 1, 10],
					enableExemplars: true,
					registers: [registry],
				});

				histogramInstance.observe({
					value: 100,
					exemplarLabels: { traceId: 'trace_inf' },
				});

				const vals = (await histogramInstance.get()).values;
				expect(getValueByLabel(-1, vals).value).toEqual(0);
				expect(getValueByLabel(-1, vals).exemplar).toEqual(null);
				expect(getValueByLabel('+Inf', vals).value).toEqual(1);
				expect(getValueByLabel('+Inf', vals).exemplar.labelSet.traceId).toEqual(
					'trace_inf',
				);
				expect(getValueByLabel('+Inf', vals).exemplar.value).toEqual(100);
			});
			it('should throw if exemplar is too long', async () => {
				const histogramInstance = new Histogram({
					name: 'histogram_too_long_exemplar_test',
					help: 'test',
					labelNames: ['method', 'code'],
					enableExemplars: true,
				});

				expect(() => {
					histogramInstance.observe({
						value: 0.007,
						labels: { method: 'get', code: '200' },
						exemplarLabels: {
							traceId: 'j'.repeat(100),
							spanId: 'j'.repeat(100),
						},
					});
				}).toThrow('Label set size must be smaller than 128 UTF-8 chars');
			});

			it('should time request, with exemplar', async () => {
				jest.useFakeTimers('modern');
				jest.setSystemTime(0);
				const histogramInstance = new Histogram({
					name: 'histogram_start_timer_exemplar_test',
					help: 'test',
					labelNames: ['method', 'code'],
					enableExemplars: true,
				});
				const end = histogramInstance.startTimer({
					method: 'get',
					code: '200',
				});

				jest.advanceTimersByTime(500);
				end();

				const valuePair = getValueByLabel(
					0.5,
					(await histogramInstance.get()).values,
				);
				expect(valuePair.value).toEqual(1);
				jest.useRealTimers();
			});

			it('should allow exemplar labels before and after timers', async () => {
				jest.useFakeTimers('modern');
				jest.setSystemTime(0);
				const histogramInstance = new Histogram({
					name: 'histogram_start_timer_exemplar_label_test',
					help: 'test',
					labelNames: ['method', 'code'],
					enableExemplars: true,
				});
				const end = histogramInstance.startTimer(
					{ method: 'get' },
					{ traceId: 'trace_id_test_1' },
				);

				jest.advanceTimersByTime(500);
				end({ code: '200' }, { spanId: 'span_id_test_1' });

				const vals = (await histogramInstance.get()).values;
				expect(getValuesByLabel(0.5, vals)[0].value).toEqual(1);
				expect(
					getValuesByLabel(0.5, vals)[0].exemplar.labelSet.traceId,
				).toEqual('trace_id_test_1');
				jest.useRealTimers();
			});

			describe('when the exemplar labels are not provided during subsequent metric updates', () => {
				it('does not update the counter metric exemplar value ', async () => {
					const counterInstance = new Counter({
						name: 'counter_exemplar_value_test',
						help: 'help',
						labelNames: ['method', 'code'],
						enableExemplars: true,
					});

					counterInstance.inc({
						value: 2,
						labels: { method: 'get', code: '200' },
						exemplarLabels: {
							traceId: 'trace_id_test',
							spanId: 'span_id_test',
						},
					});

					counterInstance.inc({
						value: 4,
						labels: { method: 'get', code: '200' },
					});

					const vals = await counterInstance.get();
					expect(vals.values[0].value).toEqual(6);
					expect(vals.values[0].exemplar.value).toEqual(2);
					expect(vals.values[0].exemplar.labelSet.traceId).toEqual(
						'trace_id_test',
					);
					expect(vals.values[0].exemplar.labelSet.spanId).toEqual(
						'span_id_test',
					);
				});

				it('does not update the histogram metric exemplar value ', async () => {
					const histogramInstance = new Histogram({
						name: 'histogram_exemplar_value_test',
						help: 'test',
						labelNames: ['method', 'code'],
						enableExemplars: true,
					});

					histogramInstance.observe({
						value: 0.3,
						labels: { method: 'get', code: '200' },
						exemplarLabels: {
							traceId: 'trace_id_test_1',
							spanId: 'span_id_test_1',
						},
					});
					histogramInstance.observe({
						value: 0.4,
						labels: { method: 'get', code: '200' },
					});

					const vals = (await histogramInstance.get()).values;

					expect(getValuesByLabel(0.5, vals)[0].value).toEqual(2);
					expect(
						getValuesByLabel(0.5, vals)[0].exemplar.labelSet.traceId,
					).toEqual('trace_id_test_1');
					expect(
						getValuesByLabel(0.5, vals)[0].exemplar.labelSet.spanId,
					).toEqual('span_id_test_1');
					expect(getValuesByLabel(0.5, vals)[0].exemplar.value).toEqual(0.3);
				});
			});

			function getValueByLabel(label, values, key) {
				return values.reduce((acc, val) => {
					if (val.labels && val.labels[key || 'le'] === label) {
						acc = val;
					}
					return acc;
				}, {});
			}
			function getValuesByLabel(label, values, key) {
				return values.reduce((acc, val) => {
					if (val.labels && val.labels[key || 'le'] === label) {
						acc.push(val);
					}
					return acc;
				}, []);
			}
		},
	);
});
