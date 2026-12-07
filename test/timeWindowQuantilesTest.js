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

describe('timeWindowQuantiles', () => {
	const TimeWindowQuantiles = require('../lib/timeWindowQuantiles');
	let instance;
	let clock;

	beforeEach(() => {
		jest.useFakeTimers('modern');
		jest.setSystemTime(0);
		instance = new TimeWindowQuantiles(5, 5);
	});

	describe('methods', () => {
		it('#push', () => {
			instance.push(1);
			instance.ringBuffer.forEach(td => {
				expect(td.centroids.size).toEqual(1);
			});
		});

		it('#reset', () => {
			instance.push(1);
			instance.reset();
			instance.ringBuffer.forEach(td => {
				expect(td.centroids.size).toEqual(0);
			});
		});

		it('#compress', () => {
			instance.push(1);
			instance.compress();
			instance.ringBuffer.forEach(td => {
				expect(td.centroids.size).toEqual(1);
			});
		});

		it('#percentile', () => {
			instance.push(1);
			expect(instance.percentile(0.5)).toEqual(1);
		});
	});

	describe('rotation', () => {
		it('rotatation interval should be configured', () => {
			let localInstance = new TimeWindowQuantiles(undefined, undefined);
			expect(localInstance.durationBetweenRotatesMillis).toEqual(Infinity);
			localInstance = new TimeWindowQuantiles(1, 1);
			expect(localInstance.durationBetweenRotatesMillis).toEqual(1000);
			localInstance = new TimeWindowQuantiles(10, 5);
			expect(localInstance.durationBetweenRotatesMillis).toEqual(2000);
		});

		it('should rotate', () => {
			instance.push(1);
			expect(instance.currentBuffer).toEqual(0);
			jest.advanceTimersByTime(1001);
			instance.percentile(0.5);
			expect(instance.currentBuffer).toEqual(1);
			jest.advanceTimersByTime(1001);
			instance.percentile(0.5);
			expect(instance.currentBuffer).toEqual(2);
			jest.advanceTimersByTime(1001);
			instance.percentile(0.5);
			expect(instance.currentBuffer).toEqual(3);
			jest.advanceTimersByTime(1001);
			instance.percentile(0.5);
			expect(instance.currentBuffer).toEqual(4);
			jest.advanceTimersByTime(1001);
			instance.percentile(0.5);
			expect(instance.currentBuffer).toEqual(0);

			instance.ringBuffer.forEach(td => {
				expect(td.centroids.size).toEqual(0);
			});
		});

		it('should rotate past several buckets in one step', () => {
			instance.push(1);
			jest.advanceTimersByTime(2500);
			instance.percentile(0.5);
			expect(instance.currentBuffer).toEqual(2);
			expect(instance.lastRotateTimestampMillis).toEqual(2000);
			expect(instance.ringBuffer[0].centroids.size).toEqual(0);
			expect(instance.ringBuffer[1].centroids.size).toEqual(0);
			expect(instance.percentile(0.5)).toEqual(1);
		});

		it('should not rotate before more than a bucket duration has passed', () => {
			jest.advanceTimersByTime(1000);
			instance.percentile(0.5);
			expect(instance.currentBuffer).toEqual(0);
			jest.advanceTimersByTime(1000);
			instance.percentile(0.5);
			expect(instance.currentBuffer).toEqual(1);
			expect(instance.lastRotateTimestampMillis).toEqual(1000);
		});

		it('should handle a large clock jump without stepping each bucket', () => {
			// E.g. created while Date was faked at epoch 0, then used with the
			// real clock: about 1.8e9 bucket durations have passed.
			instance.push(1);
			const jump = 1_800_000_000_500;
			jest.advanceTimersByTime(jump);

			// The fake timers also fake hrtime and performance, so time the
			// call with the real system clock.
			const started = jest.getRealSystemTime();
			expect(instance.size()).toEqual(0);
			expect(jest.getRealSystemTime() - started).toBeLessThan(1000);

			const rotations = Math.ceil(jump / 1000) - 1;
			expect(instance.currentBuffer).toEqual(rotations % 5);
			expect(instance.lastRotateTimestampMillis).toEqual(rotations * 1000);
			instance.ringBuffer.forEach(td => {
				expect(td.centroids.size).toEqual(0);
			});

			instance.push(2);
			expect(instance.percentile(0.5)).toEqual(2);
		});
	});
});
