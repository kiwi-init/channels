//! Port of packages/core/src/versions.ts.

use std::cmp::Ordering;

/// `compareVersions`: `Less`, `Equal` or `Greater` as `a` is older, the same as or newer than `b`.
pub fn compare_versions(a: &str, b: &str) -> Ordering {
    fn parse(v: &str) -> (Vec<u64>, Option<&str>) {
        let t = v.trim();
        let t = t.strip_prefix('v').unwrap_or(t);
        let mut it = t.splitn(2, '-');
        let core = it.next().unwrap_or("");
        let pre = it.next();
        // `Number(n) || 0`: anything that isn't a number counts as 0.
        let nums = core
            .split('.')
            .map(|n| {
                n.parse::<f64>()
                    .ok()
                    .filter(|x| x.is_finite())
                    .map(|x| x as u64)
                    .unwrap_or(0)
            })
            .collect();
        (nums, pre)
    }
    let (xn, xp) = parse(a);
    let (yn, yp) = parse(b);
    for i in 0..3 {
        let p = xn.get(i).copied().unwrap_or(0);
        let q = yn.get(i).copied().unwrap_or(0);
        if p != q {
            return p.cmp(&q);
        }
    }
    match (xp, yp) {
        (None, None) => Ordering::Equal,
        (Some(x), Some(y)) if x == y => Ordering::Equal,
        (None, Some(_)) => Ordering::Greater,
        (Some(_), None) => Ordering::Less,
        (Some(x), Some(y)) => {
            let xs: Vec<&str> = x.split('.').collect();
            let ys: Vec<&str> = y.split('.').collect();
            for i in 0..xs.len().max(ys.len()) {
                let (Some(p), Some(q)) = (xs.get(i), ys.get(i)) else {
                    // The side that runs out first is the older one.
                    return if xs.get(i).is_none() {
                        Ordering::Less
                    } else {
                        Ordering::Greater
                    };
                };
                let numeric = !p.is_empty()
                    && !q.is_empty()
                    && p.bytes().all(|c| c.is_ascii_digit())
                    && q.bytes().all(|c| c.is_ascii_digit());
                let d = if numeric {
                    p.parse::<u128>()
                        .unwrap_or(0)
                        .cmp(&q.parse::<u128>().unwrap_or(0))
                } else {
                    p.cmp(q)
                };
                if d != Ordering::Equal {
                    return d;
                }
            }
            Ordering::Equal
        }
    }
}

#[cfg(test)]
mod tests {
    use super::compare_versions;
    use std::cmp::Ordering::*;

    #[test]
    fn orders_core_then_prerelease() {
        assert_eq!(compare_versions("2.1.296", "2.1.296"), Equal);
        assert_eq!(compare_versions("2.1.295", "2.1.296"), Less);
        assert_eq!(compare_versions("v2.2", "2.1.9"), Greater);
        assert_eq!(compare_versions("2.1.296-rc.1", "2.1.296"), Less);
        assert_eq!(compare_versions("2.1.296", "2.1.296-rc.1"), Greater);
        assert_eq!(compare_versions("1.0.0-rc.10", "1.0.0-rc.9"), Greater);
        assert_eq!(compare_versions("1.0.0-alpha", "1.0.0-beta"), Less);
        assert_eq!(compare_versions("1.0.0-rc", "1.0.0-rc.1"), Less);
    }
}
