export class Moves {
  private latest = 0;

  async find<T>(look: () => Promise<T | null>): Promise<T | null> {
    const mine = ++this.latest;
    const found = await look();
    return mine === this.latest ? found : null;
  }

  stay(): void {
    this.latest += 1;
  }
}
