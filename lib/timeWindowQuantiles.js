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

const { TDigest } = require('tdigest');

class TimeWindowQuantiles {
	constructor(maxAgeSeconds, ageBuckets) {
		this.maxAgeSeconds = maxAgeSeconds || 0;
		this.ageBuckets = ageBuckets || 0;

		this.shouldRotate = maxAgeSeconds && ageBuckets;

		this.ringBuffer = Array(ageBuckets).fill(new TDigest());
		this.currentBuffer = 0;

		this.lastRotateTimestampMillis = Date.now();
		this.durationBetweenRotatesMillis =
			(maxAgeSeconds * 1000) / ageBuckets || Infinity;
	}

	size() {
		const bucket = rotate.call(this);
		return bucket.size();
	}

	percentile(quantile) {
		const bucket = rotate.call(this);
		return bucket.percentile(quantile);
	}

	push(value) {
		rotate.call(this);
		this.ringBuffer.forEach(bucket => {
			bucket.push(value);
		});
	}

	reset() {
		this.ringBuffer.forEach(bucket => {
			bucket.reset();
		});
	}

	compress() {
		this.ringBuffer.forEach(bucket => {
			bucket.compress();
		});
	}
}

function rotate() {
	if (!this.shouldRotate) {
		return this.ringBuffer[this.currentBuffer];
	}

	const timeSinceLastRotateMillis = Date.now() - this.lastRotateTimestampMillis;
	// Rotate once per whole bucket duration that has passed, the same count
	// as stepping one bucket at a time while more than a duration remains.
	// It is computed at once so that a large clock jump (for example a Summary
	// created while Date was faked) does not loop once per elapsed bucket.
	const rotations = Math.max(
		0,
		Math.ceil(timeSinceLastRotateMillis / this.durationBetweenRotatesMillis) -
			1,
	);
	if (rotations === 0) {
		return this.ringBuffer[this.currentBuffer];
	}

	// Past one full ring every bucket has aged out, so clearing each bucket
	// once is enough.
	const length = this.ringBuffer.length;
	for (let i = 0; i < Math.min(rotations, length); i++) {
		this.ringBuffer[(this.currentBuffer + i) % length] = new TDigest();
	}
	this.currentBuffer = (this.currentBuffer + rotations) % length;
	this.lastRotateTimestampMillis +=
		rotations * this.durationBetweenRotatesMillis;

	return this.ringBuffer[this.currentBuffer];
}

module.exports = TimeWindowQuantiles;
