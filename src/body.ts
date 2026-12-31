/**
 * A request's body read as it comes: a line of JSON, then files one after
 * another. Files only pass through, so a big one costs no memory and hardly
 * any CPU time.
 */
export class Body {
  private rest: Uint8Array<ArrayBufferLike> = new Uint8Array();
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader();
  }

  /** Adds the next piece to the rest; false at the end. */
  private async more(): Promise<boolean> {
    const { done, value } = await this.reader.read();
    if (done) return false;
    const joined = new Uint8Array(this.rest.length + value.length);
    joined.set(this.rest);
    joined.set(value, this.rest.length);
    this.rest = joined;
    return true;
  }

  /** The text up to the first line break or the end, null past `max` bytes. */
  async line(max: number): Promise<string | null> {
    let end = this.rest.indexOf(10);
    while (end === -1 && this.rest.length <= max && (await this.more()))
      end = this.rest.indexOf(10);
    const line = end === -1 ? this.rest : this.rest.subarray(0, end);
    if (line.length > max) return null;
    this.rest = this.rest.subarray(end === -1 ? line.length : end + 1);
    return new TextDecoder().decode(line);
  }

  /** The next bytes, without taking them; fewer at the end. */
  async peek(count: number): Promise<Uint8Array> {
    while (this.rest.length < count && (await this.more()));
    return this.rest.subarray(0, count);
  }

  /** Sends the next `size` bytes on; throws when the body ends before. */
  async pipe(size: number, to: WritableStream): Promise<void> {
    const writer = to.getWriter();
    try {
      for (let left = size; left > 0;) {
        if (this.rest.length === 0 && !(await this.more()))
          throw new Error("The body ended early.");
        const part = this.rest.subarray(0, left);
        await writer.write(part);
        this.rest = this.rest.subarray(part.length);
        left -= part.length;
      }
      await writer.close();
    } catch (e) {
      await writer.abort(e).catch(() => {});
      throw e;
    }
  }

  /** Reads what's left away: a browser still sending wouldn't see the answer. */
  async drain(): Promise<void> {
    this.rest = new Uint8Array();
    while (!(await this.reader.read()).done);
  }
}
