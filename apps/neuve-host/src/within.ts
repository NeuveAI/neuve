/** Bound the wait without cancelling the work. The caller still owns any connection. */
export async function within<T>(work: Promise<T>, seconds = 10, failure = "The host did not answer"): Promise<T> {
	const timeout = Promise.withResolvers<never>();
	using _timer = setTimeout(() => timeout.reject(new Error(`${failure} within ${seconds} seconds`)), seconds * 1000);
	return await Promise.race([work, timeout.promise]);
}
