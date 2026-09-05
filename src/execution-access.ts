/** 主工作区串行执行入口。检查必须发生在出队后，而不是同轮工具的 preflight。 */
export class ExecutionAccess {
	private tail: Promise<unknown> = Promise.resolve();
	run<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.tail.then(operation);
		this.tail = result.catch(() => {});
		return result;
	}
}
