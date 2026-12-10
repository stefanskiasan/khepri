//! Exact rational time for Khepri.
//!
//! Every timestamp is a reduced fraction of seconds. This avoids floating
//! point drift (e.g. 29.97 fps = 30000/1001) and makes sub-frame sampling
//! (motion blur) exact. The TypeScript SDK (`@khepri-video/core`) implements the
//! same semantics; both are checked against the shared corpus in
//! `spec/time-corpus.txt`.

use std::cmp::Ordering;
use std::fmt;

/// Errors produced when constructing time values.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TimeError {
    /// The denominator was zero.
    ZeroDenominator,
    /// A frame rate must be strictly positive.
    NonPositiveFps,
    /// An arithmetic result did not fit into 64 bits.
    Overflow,
}

impl fmt::Display for TimeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ZeroDenominator => f.write_str("denominator must not be zero"),
            Self::NonPositiveFps => f.write_str("frame rate must be positive"),
            Self::Overflow => f.write_str("time arithmetic overflowed"),
        }
    }
}

impl std::error::Error for TimeError {}

fn gcd(mut a: u128, mut b: u128) -> u128 {
    while b != 0 {
        (a, b) = (b, a % b);
    }
    a
}

/// A reduced, signed fraction. The denominator is always positive.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Rational {
    num: i64,
    den: u64,
}

impl Rational {
    pub const ZERO: Self = Self { num: 0, den: 1 };

    /// Creates a reduced fraction `num / den`.
    ///
    /// # Errors
    /// Returns [`TimeError::ZeroDenominator`] if `den == 0`.
    pub fn new(num: i64, den: i64) -> Result<Self, TimeError> {
        if den == 0 {
            return Err(TimeError::ZeroDenominator);
        }
        let negative = (num < 0) != (den < 0);
        Self::from_parts(
            negative,
            u128::from(num.unsigned_abs()),
            u128::from(den.unsigned_abs()),
        )
    }

    fn from_parts(negative: bool, num: u128, den: u128) -> Result<Self, TimeError> {
        let g = gcd(num, den).max(1);
        let (n, d) = (num / g, den / g);
        let n = i64::try_from(n).map_err(|_| TimeError::Overflow)?;
        let d = u64::try_from(d).map_err(|_| TimeError::Overflow)?;
        Ok(Self {
            num: if negative { -n } else { n },
            den: d,
        })
    }

    #[must_use]
    pub const fn integer(n: i64) -> Self {
        Self { num: n, den: 1 }
    }

    #[must_use]
    pub const fn numer(self) -> i64 {
        self.num
    }

    #[must_use]
    pub const fn denom(self) -> u64 {
        self.den
    }

    /// `self + other`.
    ///
    /// # Errors
    /// Returns [`TimeError::Overflow`] if the result does not fit.
    pub fn checked_add(self, other: Self) -> Result<Self, TimeError> {
        let a = i128::from(self.num) * i128::from(other.den);
        let b = i128::from(other.num) * i128::from(self.den);
        let n = a.checked_add(b).ok_or(TimeError::Overflow)?;
        let d = u128::from(self.den) * u128::from(other.den);
        Self::from_parts(n < 0, n.unsigned_abs(), d)
    }

    /// `self * other`.
    ///
    /// # Errors
    /// Returns [`TimeError::Overflow`] if the result does not fit.
    pub fn checked_mul(self, other: Self) -> Result<Self, TimeError> {
        let n = i128::from(self.num) * i128::from(other.num);
        let d = u128::from(self.den) * u128::from(other.den);
        Self::from_parts(n < 0, n.unsigned_abs(), d)
    }

    /// Largest integer `<= self`. Never panics: `|floor| <= |num|` always fits.
    #[must_use]
    pub fn floor(self) -> i64 {
        match i64::try_from(self.den) {
            Ok(d) => self.num.div_euclid(d),
            // den > i64::MAX implies |self| < 1.
            Err(_) => {
                if self.num < 0 {
                    -1
                } else {
                    0
                }
            }
        }
    }

    /// Lossy conversion for display and interop only — never for scheduling.
    #[must_use]
    #[allow(clippy::cast_precision_loss)]
    pub fn to_f64(self) -> f64 {
        self.num as f64 / self.den as f64
    }
}

impl Ord for Rational {
    fn cmp(&self, other: &Self) -> Ordering {
        (i128::from(self.num) * i128::from(other.den))
            .cmp(&(i128::from(other.num) * i128::from(self.den)))
    }
}

impl PartialOrd for Rational {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl fmt::Display for Rational {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.den == 1 {
            write!(f, "{}", self.num)
        } else {
            write!(f, "{}/{}", self.num, self.den)
        }
    }
}

/// A frame grid: maps frame indices to exact seconds and back.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FrameRate(Rational);

impl FrameRate {
    /// Creates a frame rate of `num / den` frames per second.
    ///
    /// # Errors
    /// Fails for a zero denominator or a non-positive rate.
    pub fn new(num: i64, den: i64) -> Result<Self, TimeError> {
        let r = Rational::new(num, den)?;
        if r.numer() <= 0 {
            return Err(TimeError::NonPositiveFps);
        }
        Ok(Self(r))
    }

    /// NTSC 29.97 fps.
    #[must_use]
    pub fn ntsc_30() -> Self {
        Self(Rational {
            num: 30000,
            den: 1001,
        })
    }

    #[must_use]
    pub const fn as_rational(self) -> Rational {
        self.0
    }

    /// Exact start time (seconds) of `frame` plus a sub-frame offset in
    /// `[0, 1)`, e.g. `sub = 1/2` for the middle of the frame.
    ///
    /// # Errors
    /// Returns [`TimeError::Overflow`] for absurdly large inputs.
    pub fn time_of(self, frame: i64, sub: Rational) -> Result<Rational, TimeError> {
        let frames = Rational::integer(frame).checked_add(sub)?;
        // seconds = frames / fps = frames * den / num
        let inv = Rational::new(
            i64::try_from(self.0.denom()).map_err(|_| TimeError::Overflow)?,
            self.0.numer(),
        )?;
        frames.checked_mul(inv)
    }

    /// The frame that contains time `t` (floor quantization). This is the
    /// single quantization rule every Khepri component must use.
    ///
    /// # Errors
    /// Returns [`TimeError::Overflow`] for absurdly large inputs.
    pub fn frame_at(self, t: Rational) -> Result<i64, TimeError> {
        Ok(t.checked_mul(self.0)?.floor())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn r(n: i64, d: i64) -> Rational {
        Rational::new(n, d).unwrap()
    }

    #[test]
    fn reduces_and_normalizes_sign() {
        assert_eq!(r(2, 4), r(1, 2));
        assert_eq!(r(1, -2), r(-1, 2));
        assert_eq!(r(-1, 2).denom(), 2);
        assert_eq!(Rational::new(1, 0), Err(TimeError::ZeroDenominator));
    }

    #[test]
    fn ntsc_has_no_drift_over_an_hour() {
        let fps = FrameRate::ntsc_30();
        // 107_892 frames at 29.97 fps is exactly 3599.9964 s.
        let t = fps.time_of(107_892, Rational::ZERO).unwrap();
        assert_eq!(t, r(107_892 * 1001, 30000));
        assert_eq!(fps.frame_at(t).unwrap(), 107_892);
    }

    #[test]
    fn frame_roundtrip_is_exact_for_all_common_rates() {
        for (n, d) in [
            (24, 1),
            (25, 1),
            (30, 1),
            (60, 1),
            (24000, 1001),
            (30000, 1001),
            (60000, 1001),
        ] {
            let fps = FrameRate::new(n, d).unwrap();
            for frame in [0, 1, 2, 999, 123_456] {
                let t = fps.time_of(frame, Rational::ZERO).unwrap();
                assert_eq!(fps.frame_at(t).unwrap(), frame, "fps {n}/{d} frame {frame}");
                let mid = fps.time_of(frame, r(1, 2)).unwrap();
                assert_eq!(fps.frame_at(mid).unwrap(), frame);
            }
        }
    }

    #[test]
    fn negative_times_floor_correctly() {
        let fps = FrameRate::new(30, 1).unwrap();
        assert_eq!(fps.frame_at(r(-1, 60)).unwrap(), -1);
    }

    #[test]
    fn rejects_bad_fps() {
        assert_eq!(FrameRate::new(0, 1), Err(TimeError::NonPositiveFps));
        assert_eq!(FrameRate::new(-30, 1), Err(TimeError::NonPositiveFps));
    }
}
