/**
 * Exact rational time — the TypeScript twin of the Rust crate `khepri-time`.
 * Both are checked against `spec/time-corpus.txt`. Never schedule with floats.
 */

export class TimeError extends Error {
  override name = 'TimeError';
}

const abs = (n: bigint): bigint => (n < 0n ? -n : n);

function gcd(a: bigint, b: bigint): bigint {
  a = abs(a);
  b = abs(b);
  while (b !== 0n) [a, b] = [b, a % b];
  return a;
}

/** A reduced fraction with a positive denominator. Immutable. */
export class Rational {
  readonly num: bigint;
  readonly den: bigint;

  static readonly ZERO = new Rational(0n, 1n);

  constructor(num: bigint | number, den: bigint | number = 1n) {
    let n = BigInt(num);
    let d = BigInt(den);
    if (d === 0n) throw new TimeError('denominator must not be zero');
    if (d < 0n) {
      n = -n;
      d = -d;
    }
    const g = gcd(n, d) || 1n;
    this.num = n / g;
    this.den = d / g;
  }

  add(o: Rational): Rational {
    return new Rational(this.num * o.den + o.num * this.den, this.den * o.den);
  }

  mul(o: Rational): Rational {
    return new Rational(this.num * o.num, this.den * o.den);
  }

  /** Largest integer <= this (BigInt division truncates, so fix negatives). */
  floor(): bigint {
    const q = this.num / this.den;
    return this.num < 0n && q * this.den !== this.num ? q - 1n : q;
  }

  equals(o: Rational): boolean {
    return this.num === o.num && this.den === o.den;
  }

  compare(o: Rational): -1 | 0 | 1 {
    const a = this.num * o.den;
    const b = o.num * this.den;
    return a < b ? -1 : a > b ? 1 : 0;
  }

  /** Lossy — for display and interop only. */
  toNumber(): number {
    return Number(this.num) / Number(this.den);
  }

  toString(): string {
    return this.den === 1n ? `${this.num}` : `${this.num}/${this.den}`;
  }
}

/** A frame grid mapping frame indices to exact seconds and back. */
export class FrameRate {
  readonly rate: Rational;

  constructor(num: bigint | number, den: bigint | number = 1n) {
    this.rate = new Rational(num, den);
    if (this.rate.num <= 0n) throw new TimeError('frame rate must be positive');
  }

  static readonly NTSC_30 = new FrameRate(30000n, 1001n);

  /** Exact start time (seconds) of `frame` plus a sub-frame offset in [0, 1). */
  timeOf(frame: bigint | number, sub: Rational = Rational.ZERO): Rational {
    return new Rational(BigInt(frame)).add(sub).mul(new Rational(this.rate.den, this.rate.num));
  }

  /** The frame containing time `t` — the single quantization rule in Khepri. */
  frameAt(t: Rational): bigint {
    return t.mul(this.rate).floor();
  }
}
