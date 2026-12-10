//! Checks khepri-time against the corpus shared with `@khepri-video/core`.

use khepri_time::{FrameRate, Rational};

const CORPUS: &str = include_str!("../../../../spec/time-corpus.txt");

#[test]
fn matches_shared_corpus() {
    let mut cases = 0;
    for line in CORPUS.lines().map(str::trim) {
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let v: Vec<i64> = line
            .split_whitespace()
            .map(|x| x.parse().unwrap())
            .collect();
        let [fn_, fd, frame, sn, sd, tn, td] = v[..] else {
            panic!("bad corpus line: {line}");
        };
        let fps = FrameRate::new(fn_, fd).unwrap();
        let t = fps.time_of(frame, Rational::new(sn, sd).unwrap()).unwrap();
        assert_eq!(t, Rational::new(tn, td).unwrap(), "time_of: {line}");
        assert_eq!(fps.frame_at(t).unwrap(), frame, "frame_at: {line}");
        cases += 1;
    }
    assert!(cases >= 10, "corpus unexpectedly small");
}
