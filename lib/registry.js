// Copyright The Prometheus Authors
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

'use strict';

const {
	getValueAsString,
	getOpenMetrics20ValueAsString,
	formatTimestamp,
	Grouper,
} = require('./util');
const { aggregators } = require('./metricAggregators');
const {
	ALLOW_UTF8,
	ESCAPE_UNDERSCORES,
	ESCAPING_SCHEMES,
} = require('./validation');

const PROMETHEUS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';
const OPENMETRICS_0_0_1_CONTENT_TYPE =
	'application/openmetrics-text; version=0.0.1; charset=utf-8';
const OPENMETRICS_CONTENT_TYPE =
	'application/openmetrics-text; version=1.0.0; charset=utf-8';
const OPENMETRICS_2_0_CONTENT_TYPE =
	'application/openmetrics-text; version=2.0.0; charset=utf-8';
const OPENMETRICS_2_0_RC_CONTENT_TYPE =
	'application/openmetrics-text; version=2.0.0-rc; charset=utf-8';

const SUPPORTED_CONTENT_TYPES = [
	PROMETHEUS_CONTENT_TYPE,
	OPENMETRICS_0_0_1_CONTENT_TYPE,
	OPENMETRICS_CONTENT_TYPE,
	OPENMETRICS_2_0_CONTENT_TYPE,
	OPENMETRICS_2_0_RC_CONTENT_TYPE,
];

const DEFAULT_ACCEPTED_FORMATS = [
	OPENMETRICS_2_0_RC_CONTENT_TYPE,
	OPENMETRICS_2_0_CONTENT_TYPE,
	OPENMETRICS_CONTENT_TYPE,
	OPENMETRICS_0_0_1_CONTENT_TYPE,
	PROMETHEUS_CONTENT_TYPE,
];

const FORMAT_METADATA = new Map([
	[
		PROMETHEUS_CONTENT_TYPE,
		{
			baseContentType: PROMETHEUS_CONTENT_TYPE,
			type: 'text',
			subtype: 'plain',
			version: '0.0.4',
		},
	],
	[
		OPENMETRICS_0_0_1_CONTENT_TYPE,
		{
			baseContentType: OPENMETRICS_0_0_1_CONTENT_TYPE,
			type: 'application',
			subtype: 'openmetrics-text',
			version: '0.0.1',
		},
	],
	[
		OPENMETRICS_CONTENT_TYPE,
		{
			baseContentType: OPENMETRICS_CONTENT_TYPE,
			type: 'application',
			subtype: 'openmetrics-text',
			version: '1.0.0',
		},
	],
	[
		OPENMETRICS_2_0_CONTENT_TYPE,
		{
			baseContentType: OPENMETRICS_2_0_CONTENT_TYPE,
			type: 'application',
			subtype: 'openmetrics-text',
			version: '2.0.0',
		},
	],
	[
		OPENMETRICS_2_0_RC_CONTENT_TYPE,
		{
			baseContentType: OPENMETRICS_2_0_RC_CONTENT_TYPE,
			type: 'application',
			subtype: 'openmetrics-text',
			version: '2.0.0-rc',
		},
	],
]);

function parseAcceptClauses(acceptHeader) {
	const parsedClauses = [];
	const clauses = acceptHeader.split(',');

	for (let clauseIdx = 0; clauseIdx < clauses.length; clauseIdx++) {
		const rawClause = clauses[clauseIdx].trim();
		if (!rawClause) continue;

		const parts = rawClause.split(';').map(p => p.trim());
		const mediaRange = parts[0].toLowerCase();
		const slashIdx = mediaRange.indexOf('/');
		if (slashIdx === -1) continue;
		const type = mediaRange.slice(0, slashIdx).trim();
		const subtype = mediaRange.slice(slashIdx + 1).trim();
		if (!type || !subtype || (type === '*' && subtype !== '*')) {
			continue;
		}

		let q = 1.0;
		const params = {};
		let validClause = true;

		for (let i = 1; i < parts.length; i++) {
			if (!parts[i]) continue;
			const eqIdx = parts[i].indexOf('=');
			if (eqIdx === -1) continue;
			const k = parts[i].slice(0, eqIdx).trim().toLowerCase();
			const v = parts[i]
				.slice(eqIdx + 1)
				.trim()
				.replace(/^"(.*)"$/, '$1');
			if (k === 'q') {
				const parsedQ = Number(v);
				if (v === '' || Number.isNaN(parsedQ) || parsedQ < 0 || parsedQ > 1) {
					validClause = false;
					break;
				}
				q = parsedQ;
			} else {
				params[k] = v;
			}
		}

		if (!validClause) {
			continue;
		}
		if (
			params.charset !== undefined &&
			params.charset.toLowerCase() !== 'utf-8'
		) {
			continue;
		}

		parsedClauses.push({ type, subtype, q, params, clauseIdx });
	}

	return parsedClauses;
}

function matchesVersion(formatVersion, requestedVersion) {
	if (formatVersion === '2.0.0-rc') {
		return (
			requestedVersion === '2.0.0-rc' ||
			requestedVersion.startsWith('2.0.0-rc.')
		);
	}
	return requestedVersion === formatVersion;
}

function getClauseSpecificity(clause, formatMeta) {
	if (clause.type !== '*' && clause.type !== formatMeta.type) {
		return 0;
	}
	if (clause.subtype !== '*' && clause.subtype !== formatMeta.subtype) {
		return 0;
	}
	const hasVersion = clause.params.version !== undefined;
	if (
		hasVersion &&
		!matchesVersion(formatMeta.version, clause.params.version)
	) {
		return 0;
	}

	const rangeSpecificity =
		clause.type === '*' ? 1 : clause.subtype === '*' ? 2 : 3;
	return (rangeSpecificity << 1) | (hasVersion ? 1 : 0);
}

function unversionedOpenMetricsRank(baseContentType) {
	if (baseContentType === OPENMETRICS_0_0_1_CONTENT_TYPE) {
		return 0;
	}
	if (baseContentType === OPENMETRICS_CONTENT_TYPE) {
		return 1;
	}
	return 2;
}

function isBetterCandidate(candidate, bestMatch, minUnversionedOmRank) {
	if (!bestMatch) {
		return true;
	}
	if (candidate.q !== bestMatch.q) {
		return candidate.q > bestMatch.q;
	}
	if (candidate.specificity !== bestMatch.specificity) {
		return candidate.specificity > bestMatch.specificity;
	}
	if (
		candidate.wildcardFallbackPriority !== bestMatch.wildcardFallbackPriority
	) {
		return (
			candidate.wildcardFallbackPriority > bestMatch.wildcardFallbackPriority
		);
	}
	const candidateEffectiveRank = candidate.isUnversionedOm
		? minUnversionedOmRank
		: candidate.acceptedRank;
	const bestEffectiveRank = bestMatch.isUnversionedOm
		? minUnversionedOmRank
		: bestMatch.acceptedRank;
	if (candidateEffectiveRank !== bestEffectiveRank) {
		return candidateEffectiveRank < bestEffectiveRank;
	}
	if (candidate.unversionedOmRank !== bestMatch.unversionedOmRank) {
		return candidate.unversionedOmRank < bestMatch.unversionedOmRank;
	}
	return candidate.acceptedRank < bestMatch.acceptedRank;
}

function parseContentTypeInfo(ct) {
	if (typeof ct !== 'string') {
		return null;
	}
	const parts = ct.split(';').map(p => p.trim());
	const mediaType = parts[0].toLowerCase();
	const params = {};
	for (let i = 1; i < parts.length; i++) {
		if (!parts[i]) continue;
		const eqIdx = parts[i].indexOf('=');
		if (eqIdx === -1) return null;
		const k = parts[i].slice(0, eqIdx).trim().toLowerCase();
		const v = parts[i]
			.slice(eqIdx + 1)
			.trim()
			.replace(/^"(.*)"$/, '$1');
		params[k] = v;
	}

	if (params.charset !== 'utf-8') {
		return null;
	}
	if (
		params.escaping !== undefined &&
		!ESCAPING_SCHEMES.includes(params.escaping)
	) {
		return null;
	}

	let baseContentType;
	let isOpenMetrics = false;
	let isOpenMetrics20 = false;
	let defaultEscaping = ESCAPE_UNDERSCORES;

	if (mediaType === 'text/plain' && params.version === '0.0.4') {
		baseContentType = PROMETHEUS_CONTENT_TYPE;
	} else if (mediaType === 'application/openmetrics-text') {
		isOpenMetrics = true;
		if (params.version === '0.0.1') {
			baseContentType = OPENMETRICS_0_0_1_CONTENT_TYPE;
		} else if (params.version === '1.0.0') {
			baseContentType = OPENMETRICS_CONTENT_TYPE;
		} else if (params.version === '2.0.0') {
			baseContentType = OPENMETRICS_2_0_CONTENT_TYPE;
			isOpenMetrics20 = true;
			defaultEscaping = ALLOW_UTF8;
		} else if (
			params.version === '2.0.0-rc' ||
			(typeof params.version === 'string' &&
				params.version.startsWith('2.0.0-rc.'))
		) {
			baseContentType = OPENMETRICS_2_0_RC_CONTENT_TYPE;
			isOpenMetrics20 = true;
			defaultEscaping = ALLOW_UTF8;
		} else {
			return null;
		}
	} else {
		return null;
	}

	return {
		baseContentType,
		isOpenMetrics,
		isOpenMetrics20,
		escaping: params.escaping ?? defaultEscaping,
		explicitEscaping: params.escaping !== undefined,
	};
}

function defaultEscapingForBase(baseContentType) {
	if (
		baseContentType === OPENMETRICS_2_0_CONTENT_TYPE ||
		baseContentType === OPENMETRICS_2_0_RC_CONTENT_TYPE
	) {
		return ALLOW_UTF8;
	}
	return ESCAPE_UNDERSCORES;
}

function withEscaping(baseContentType, escaping) {
	const scheme =
		escaping && ESCAPING_SCHEMES.includes(escaping)
			? escaping
			: defaultEscapingForBase(baseContentType);
	return `${baseContentType}; escaping=${scheme}`;
}

class Registry {
	static get PROMETHEUS_CONTENT_TYPE() {
		return PROMETHEUS_CONTENT_TYPE;
	}

	static get OPENMETRICS_0_0_1_CONTENT_TYPE() {
		return OPENMETRICS_0_0_1_CONTENT_TYPE;
	}

	static get OPENMETRICS_CONTENT_TYPE() {
		return OPENMETRICS_CONTENT_TYPE;
	}

	static get OPENMETRICS_2_0_CONTENT_TYPE() {
		return OPENMETRICS_2_0_CONTENT_TYPE;
	}

	static get OPENMETRICS_2_0_RC_CONTENT_TYPE() {
		return OPENMETRICS_2_0_RC_CONTENT_TYPE;
	}

	/**
	 * Negotiates an exposition Content-Type from an HTTP `Accept` header value
	 * against `acceptedFormats` (defaults to OpenMetrics 2.0-rc, 2.0.0, 1.0.0,
	 * 0.0.1, and Prometheus 0.0.4).
	 *
	 * @param {string} [acceptHeader]
	 * @param {string[]} [acceptedFormats]
	 * @returns {string}
	 */
	static negotiate(acceptHeader, acceptedFormats = DEFAULT_ACCEPTED_FORMATS) {
		const validAccepted = [];
		if (Array.isArray(acceptedFormats)) {
			const seen = new Set();
			for (const f of acceptedFormats) {
				const base = parseContentTypeInfo(f)?.baseContentType;
				if (base && !seen.has(base)) {
					seen.add(base);
					validAccepted.push(base);
				}
			}
		}

		const fallbackBase =
			validAccepted.length === 0 ||
			validAccepted.includes(PROMETHEUS_CONTENT_TYPE)
				? PROMETHEUS_CONTENT_TYPE
				: validAccepted[0];

		if (
			typeof acceptHeader !== 'string' ||
			acceptHeader.trim() === '' ||
			validAccepted.length === 0
		) {
			return withEscaping(fallbackBase, ESCAPE_UNDERSCORES);
		}

		const parsedClauses = parseAcceptClauses(acceptHeader);
		if (parsedClauses.length === 0) {
			return withEscaping(fallbackBase, ESCAPE_UNDERSCORES);
		}

		// Per RFC 9110 §12.5.1, resolve the most specific matching clause for
		// each accepted representation before comparing representations.
		const candidates = [];
		let minUnversionedOmRank = Infinity;

		for (
			let acceptedRank = 0;
			acceptedRank < validAccepted.length;
			acceptedRank++
		) {
			const baseContentType = validAccepted[acceptedRank];
			const formatMeta = FORMAT_METADATA.get(baseContentType);
			if (!formatMeta) continue;

			let bestClause = null;
			let bestSpecificity = 0;

			for (const clause of parsedClauses) {
				const specificity = getClauseSpecificity(clause, formatMeta);
				if (specificity === 0) continue;

				if (
					!bestClause ||
					specificity > bestSpecificity ||
					(specificity === bestSpecificity && clause.q > bestClause.q)
				) {
					bestClause = clause;
					bestSpecificity = specificity;
				}
			}

			if (!bestClause || bestClause.q === 0) {
				continue;
			}

			const isWildcard =
				bestClause.type === '*' &&
				bestClause.subtype === '*' &&
				bestClause.params.version === undefined;
			const isUnversionedOm =
				bestClause.type === 'application' &&
				bestClause.subtype === 'openmetrics-text' &&
				bestClause.params.version === undefined;

			if (isUnversionedOm && acceptedRank < minUnversionedOmRank) {
				minUnversionedOmRank = acceptedRank;
			}

			let escaping;
			if (
				bestClause.params.escaping &&
				ESCAPING_SCHEMES.includes(bestClause.params.escaping)
			) {
				escaping = bestClause.params.escaping;
			} else if (bestClause.type === '*' && bestClause.subtype === '*') {
				escaping = ESCAPE_UNDERSCORES;
			} else {
				escaping = defaultEscapingForBase(baseContentType);
			}

			candidates.push({
				baseContentType,
				escaping,
				q: bestClause.q,
				specificity: bestSpecificity,
				wildcardFallbackPriority:
					isWildcard && baseContentType === fallbackBase ? 1 : 0,
				isUnversionedOm,
				unversionedOmRank: isUnversionedOm
					? unversionedOpenMetricsRank(baseContentType)
					: 2,
				acceptedRank,
			});
		}

		if (candidates.length === 0) {
			return withEscaping(fallbackBase, ESCAPE_UNDERSCORES);
		}

		let bestMatch = null;
		for (const candidate of candidates) {
			if (isBetterCandidate(candidate, bestMatch, minUnversionedOmRank)) {
				bestMatch = candidate;
			}
		}

		return withEscaping(bestMatch.baseContentType, bestMatch.escaping);
	}

	negotiate(acceptHeader, acceptedFormats = DEFAULT_ACCEPTED_FORMATS) {
		return Registry.negotiate(acceptHeader, acceptedFormats);
	}

	constructor(regContentType = Registry.PROMETHEUS_CONTENT_TYPE) {
		this._metrics = new Map();
		this._collectors = [];
		this._defaultLabels = {};
		if (!parseContentTypeInfo(regContentType)) {
			throw new TypeError(`Content type ${regContentType} is unsupported`);
		}
		this._contentType = regContentType;
	}

	#resolveExpositionOptions(options) {
		let targetContentType = this._contentType;
		let escapingOverride;

		if (typeof options === 'string') {
			targetContentType = options;
		} else if (options && typeof options === 'object') {
			if (options.contentType) {
				targetContentType = options.contentType;
			} else if ('accept' in options || options.acceptedFormats !== undefined) {
				targetContentType = Registry.negotiate(
					options.accept,
					options.acceptedFormats,
				);
			}
			if (options.escaping) {
				if (!ESCAPING_SCHEMES.includes(options.escaping)) {
					throw new Error(`Invalid escaping scheme: ${options.escaping}`);
				}
				escapingOverride = options.escaping;
			}
		}

		const info = parseContentTypeInfo(targetContentType);
		if (!info) {
			throw new Error(`Content type ${targetContentType} is unsupported`);
		}

		return {
			...info,
			escaping: escapingOverride ?? info.escaping,
		};
	}

	/**
	 * Return all metrics
	 *
	 * @see lib/metricAggregators.js
	 * @param {string} [aggregator] - filter by aggregator type, typically used for sum.
	 * @returns {object[]}
	 */

	getMetricsAsArray(aggregator) {
		const values = this._metrics.values();
		if (aggregator === undefined) {
			return Array.from(values);
		} else {
			return Array.from(
				// metrics without an explicit aggregator default to 'sum'
				values.filter(metric => aggregator === (metric.aggregator ?? 'sum')),
			);
		}
	}

	async #getMetricAsString(metrics, formatInfo) {
		const metric =
			typeof metrics.getForPromString === 'function'
				? await metrics.getForPromString()
				: await metrics.get();

		const { isOpenMetrics, isOpenMetrics20 } = formatInfo;
		const isOpenMetrics1 = isOpenMetrics && !isOpenMetrics20;

		const family = buildMetricFamilyFormat(metric, isOpenMetrics1);
		const helpText = isOpenMetrics
			? escapeLabelValue(metric.help.replace(/\r/g, ''))
			: escapeString(metric.help);
		const values = [
			`# HELP ${family.familyName} ${helpText}`,
			`# TYPE ${family.familyName} ${metric.type}`,
		];

		if (isOpenMetrics && metric.unit) {
			values.push(`# UNIT ${family.familyName} ${escapeString(metric.unit)}`);
		}

		let defaultLabelNames = Object.keys(this._defaultLabels);
		if (defaultLabelNames.length === 0) {
			defaultLabelNames = undefined;
		}

		const valueFormatter = isOpenMetrics20
			? getOpenMetrics20ValueAsString
			: getValueAsString;

		for (const val of metric.values ?? []) {
			const { labels = {}, sharedLabels } = val;

			// Make a copy before mutating
			const seriesLabels =
				defaultLabelNames === undefined ? labels : { ...labels };
			if (defaultLabelNames !== undefined) {
				for (const labelName of defaultLabelNames) {
					seriesLabels[labelName] ??= this._defaultLabels[labelName];
				}
			}

			// We have to flatten these separately to avoid duplicate labels appearing
			// between the base labels and the shared labels
			const labelParts = formatLabels(seriesLabels, sharedLabels);
			if (sharedLabels !== undefined) {
				// A histogram declared without label names still shares an empty
				// object, and appending its flattened form would emit `{le="1",}`
				const flattenedShared = flattenSharedLabels(sharedLabels);
				if (flattenedShared) {
					labelParts.push(flattenedShared);
				}
			}
			const sampleHeader = formatSampleHeader(
				val.metricName,
				family,
				labelParts,
			);
			let fullMetricLine = `${sampleHeader} ${valueFormatter(val.value)}`;

			if (val.timestamp !== undefined) {
				fullMetricLine += ` ${formatTimestamp(val.timestamp)}`;
			}

			const { exemplar } = val;
			if (exemplar && isOpenMetrics && exemplar.timestamp !== undefined) {
				const formattedExemplars = formatLabels(exemplar.labelSet);
				fullMetricLine += ` # {${formattedExemplars.join(
					',',
				)}} ${valueFormatter(exemplar.value)} ${formatTimestamp(
					exemplar.timestamp,
				)}`;
			}
			values.push(fullMetricLine);
		}

		return values.join('\n');
	}

	async getMetricsAsString(metrics, options) {
		return this.#getMetricAsString(
			metrics,
			this.#resolveExpositionOptions(options),
		);
	}

	async metrics(options) {
		const formatInfo = this.#resolveExpositionOptions(options);
		const isOpenMetrics = formatInfo.isOpenMetrics;

		const promises = this.getMetricsAsArray().map(metric =>
			this.#getMetricAsString(metric, formatInfo),
		);

		const resolves = await Promise.all(promises);

		return isOpenMetrics
			? resolves.length > 0
				? `${resolves.join('\n')}\n# EOF\n`
				: '# EOF\n'
			: `${resolves.join('\n\n')}\n`;
	}

	registerMetric(metric) {
		const existing = this._metrics.get(metric.name);
		if (existing !== undefined && existing !== metric) {
			throw new Error(
				`A metric with the name ${metric.name} has already been registered.`,
			);
		}

		this._metrics.set(metric.name, metric);
	}

	clear() {
		this._metrics = new Map();
		this._defaultLabels = {};
	}

	/**
	 * Retrieve metrics as Objects fit for JSON formatting.
	 *
	 * @param {string} [aggregator] - filter by aggregator type, typically used for sum.
	 * @returns {Promise<*[]>}
	 */
	async getMetricsAsJSON(aggregator) {
		const metrics = [];
		let defaultLabelNames = Object.keys(this._defaultLabels);
		if (defaultLabelNames.length === 0) {
			defaultLabelNames = undefined;
		}

		const promises = this.getMetricsAsArray(aggregator).map(metric =>
			metric.get(),
		);

		const resolves = await Promise.all(promises);

		for (const item of resolves) {
			if (defaultLabelNames !== undefined && item.values !== undefined) {
				for (const val of item.values) {
					// Make a copy before mutating
					val.labels = { ...val.labels };

					for (const labelName of defaultLabelNames) {
						val.labels[labelName] ??= this._defaultLabels[labelName];
					}
				}
			}

			metrics.push(item);
		}

		return metrics;
	}

	removeSingleMetric(name) {
		this._metrics.delete(name);
	}

	getSingleMetricAsString(name, options) {
		return this.getMetricsAsString(this._metrics.get(name), options);
	}

	getSingleMetric(name) {
		return this._metrics.get(name);
	}

	setDefaultLabels(labels) {
		this._defaultLabels = labels;
	}

	resetMetrics() {
		for (const metric of this._metrics.values()) {
			metric.reset();
		}
	}

	get contentType() {
		return this._contentType;
	}

	setContentType(metricsContentType) {
		if (parseContentTypeInfo(metricsContentType)) {
			this._contentType = metricsContentType;
		} else {
			throw new Error(`Content type ${metricsContentType} is unsupported`);
		}
	}

	static merge(registers) {
		const regType = registers[0].contentType;
		for (const reg of registers) {
			if (reg.contentType !== regType) {
				throw new Error(
					'Registers can only be merged if they have the same content type',
				);
			}
		}
		const mergedRegistry = new Registry(regType);

		const metricsToMerge = registers.reduce(
			(acc, reg) => acc.concat(reg.getMetricsAsArray()),
			[],
		);

		metricsToMerge.forEach(mergedRegistry.registerMetric, mergedRegistry);
		return mergedRegistry;
	}

	/**
	 * Creates a new Registry instance from an array of metrics that were
	 * created by `registry.getMetricsAsJSON()`. Metrics are aggregated using
	 * the method specified by their `aggregator` property, or by summation if
	 * `aggregator` is undefined.
	 * @param {Array} metricsArr Array of metrics, each of which created by
	 *   `registry.getMetricsAsJSON()`.
	 * @param {string} registryType content type of the new registry. Defaults
	 * to PROMETHEUS_CONTENT_TYPE.
	 * @returns {Registry} aggregated registry.
	 */
	static aggregate(
		metricsArr,
		registryType = Registry.PROMETHEUS_CONTENT_TYPE,
	) {
		const aggregatedRegistry = new Registry();
		const metricsByName = new Grouper();

		aggregatedRegistry.setContentType(registryType);

		// Gather by name
		metricsArr.forEach(metrics => {
			metrics.forEach(metric => {
				metricsByName.add(metric.name, metric);
			});
		});

		// Aggregate gathered metrics.
		metricsByName.forEach(metrics => {
			// Metrics without an explicit aggregator are summed (see the
			// `aggregator` config docs and the worker/cluster shutdown path,
			// which relies on that default).
			const aggregatorName = metrics[0].aggregator ?? 'sum';
			const aggregatorFn = aggregators[aggregatorName];
			if (typeof aggregatorFn !== 'function') {
				throw new Error(`'${aggregatorName}' is not a defined aggregator.`);
			}
			const aggregatedMetric = aggregatorFn(metrics);
			// NB: The 'omit' aggregator returns undefined.
			if (aggregatedMetric !== undefined) {
				const aggregatedMetricWrapper = {
					get: () => aggregatedMetric,
					...aggregatedMetric,
				};
				aggregatedRegistry.registerMetric(aggregatedMetricWrapper);
			}
		});

		return aggregatedRegistry;
	}
}

function buildMetricFamilyFormat(metric, isOpenMetrics1) {
	const isOpenMetrics1Counter = isOpenMetrics1 && metric.type === 'counter';
	const rawName = isOpenMetrics1Counter
		? standardizeCounterName(metric.name)
		: metric.name;
	const familyName = escapeString(rawName);

	return {
		familyName,
		defaultSeriesName: isOpenMetrics1Counter
			? `${familyName}_total`
			: familyName,
		isOpenMetrics1Counter,
	};
}

function formatSampleHeader(valMetricName, family, labelParts) {
	let seriesName;
	if (valMetricName === undefined) {
		// Counter, Gauge, Summary quantiles, and most custom metrics omit
		// val.metricName and inherit the family's default series name.
		seriesName = family.defaultSeriesName;
	} else {
		const rawName = family.isOpenMetrics1Counter
			? standardizeCounterName(valMetricName)
			: valMetricName;
		const escapedName = escapeString(rawName);
		seriesName = family.isOpenMetrics1Counter
			? `${escapedName}_total`
			: escapedName;
	}

	const labelsString = labelParts.length ? `{${labelParts.join(',')}}` : '';
	return `${seriesName}${labelsString}`;
}

function formatLabels(labels, exclude) {
	const formatted = [];
	for (const [name, value] of Object.entries(labels)) {
		if (!exclude || !Object.hasOwn(exclude, name)) {
			formatted.push(`${name}="${escapeLabelValue(value)}"`);
		}
	}
	return formatted;
}

const sharedLabelCache = new WeakMap();
function flattenSharedLabels(labels) {
	const cached = sharedLabelCache.get(labels);
	if (cached !== undefined) {
		return cached;
	}

	const formattedLabels = formatLabels(labels);
	const flattened = formattedLabels.join(',');
	sharedLabelCache.set(labels, flattened);
	return flattened;
}
function escapeLabelValue(str) {
	if (typeof str !== 'string') {
		return str;
	}
	return escapeString(str).replace(/"/g, '\\"');
}
function escapeString(str) {
	return str.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');
}
function standardizeCounterName(name) {
	return name.replace(/_total$/, '');
}

module.exports = Registry;
module.exports.globalRegistry = new Registry();
module.exports.SUPPORTED_CONTENT_TYPES = SUPPORTED_CONTENT_TYPES;
module.exports.DEFAULT_ACCEPTED_FORMATS = DEFAULT_ACCEPTED_FORMATS;
