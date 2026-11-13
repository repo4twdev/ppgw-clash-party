// PPGW x Clash Party Gateway Edition — Standalone Split-DNS CN Domain Matcher
// Parses V2Ray GeoSite.dat (protobuf wire format) + built-in domestic TLD/domain rules.

use std::collections::HashSet;
use std::path::Path;

const BUILTIN_CN_SUFFIXES: &[&str] = &[
    "cn",
    "xn--fiqs8s", // .中国
    "xn--fiqz9s", // .中國
    "baidu.com",
    "bdstatic.com",
    "qq.com",
    "gtimg.cn",
    "gtimg.com",
    "weixin.qq.com",
    "wechat.com",
    "qpic.cn",
    "taobao.com",
    "tmall.com",
    "tbcdn.cn",
    "alicdn.com",
    "aliyun.com",
    "aliyuncs.com",
    "alipay.com",
    "1688.com",
    "jd.com",
    "360buyimg.com",
    "163.com",
    "126.net",
    "127.net",
    "bilibili.com",
    "bilivideo.com",
    "hdslb.com",
    "biliapi.net",
    "weibo.com",
    "sinaimg.cn",
    "sina.com.cn",
    "douyin.com",
    "toutiao.com",
    "bytedance.com",
    "byteimg.com",
    "zhihu.com",
    "zhimg.com",
    "xiaomi.com",
    "mi.com",
    "miui.com",
    "huawei.com",
    "vmall.com",
    "hicloud.com",
    "meituan.com",
    "dianping.com",
    "pinduoduo.com",
    "yangkeduo.com",
    "ctrip.com",
    "kuaishou.com",
    "iqiyi.com",
    "youku.com",
    "csdn.net",
    "gitee.com",
    "oschina.net",
    "sspai.com",
    "223.5.5.5",
    "119.29.29.29",
];

#[derive(Debug, Default)]
pub struct CnDomainMatcher {
    /// RootDomain / suffix matches (stored lowercase without leading dot)
    suffixes: HashSet<Box<str>>,
    /// Exact full-domain matches (stored lowercase)
    full: HashSet<Box<str>>,
    /// Substring keyword matches (stored lowercase)
    keywords: Vec<Box<str>>,
}

impl CnDomainMatcher {
    pub fn with_builtins() -> Self {
        let mut m = Self::default();
        for &s in BUILTIN_CN_SUFFIXES {
            m.suffixes.insert(s.into());
        }
        m
    }

    pub fn load_with_fallbacks(explicit: Option<&Path>) -> Self {
        let mut m = Self::with_builtins();
        let candidates = [
            explicit,
            Some(Path::new("/etc/ppgw/GeoSite.dat")),
            Some(Path::new("/var/lib/clash-party/data/GeoSite.dat")),
            Some(Path::new("/etc/config/clash/GeoSite.dat")),
        ];
        for cand in candidates.into_iter().flatten() {
            if let Ok(bytes) = std::fs::read(cand) {
                let added = m.load_geosite_bytes(&bytes, &["CN", "PRIVATE"]);
                if added > 0 {
                    tracing::info!(
                        path = %cand.display(),
                        added,
                        "loaded CN/PRIVATE domains from GeoSite.dat for standalone split-DNS"
                    );
                    break;
                }
            }
        }
        let custom_txt = Path::new("/etc/ppgw/direct-domains.txt");
        if let Ok(text) = std::fs::read_to_string(custom_txt) {
            m.load_text_lines(&text);
        }
        m
    }

    pub fn load_text_lines(&mut self, text: &str) -> usize {
        let mut added = 0usize;
        for raw in text.lines() {
            let line = raw.split('#').next().unwrap_or("").trim();
            if line.is_empty() {
                continue;
            }
            if let Some(full) = line.strip_prefix("full:") {
                let d = normalize(full);
                if !d.is_empty() && self.full.insert(d.into_boxed_str()) {
                    added += 1;
                }
            } else if let Some(kw) = line.strip_prefix("keyword:") {
                let d = normalize(kw);
                if !d.is_empty() {
                    self.keywords.push(d.into_boxed_str());
                    added += 1;
                }
            } else {
                let d = normalize(line.strip_prefix("domain:").unwrap_or(line));
                if !d.is_empty() && self.suffixes.insert(d.into_boxed_str()) {
                    added += 1;
                }
            }
        }
        added
    }

    /// Parses V2Ray `GeoSiteList` protobuf wire format:
    /// message GeoSiteList { repeated GeoSite entry = 1; }
    /// message GeoSite { string country_code = 1; repeated Domain domain = 2; }
    /// message Domain { Type type = 1; string value = 2; }
    /// enum Type { Plain = 0; Regex = 1; RootDomain = 2; Full = 3; }
    pub fn load_geosite_bytes(&mut self, mut buf: &[u8], codes: &[&str]) -> usize {
        let mut added = 0usize;
        while !buf.is_empty() {
            let Some((tag, rest)) = read_varint(buf) else {
                break;
            };
            buf = rest;
            let field_num = tag >> 3;
            let wire_type = (tag & 0x07) as u8;
            if field_num == 1 && wire_type == 2 {
                let Some((entry_bytes, tail)) = read_len_delimited(buf) else {
                    break;
                };
                buf = tail;
                added += self.parse_geosite_entry(entry_bytes, codes);
            } else {
                let Some(tail) = skip_field(buf, wire_type) else {
                    break;
                };
                buf = tail;
            }
        }
        added
    }

    fn parse_geosite_entry(&mut self, buf: &[u8], codes: &[&str]) -> usize {
        // First pass: check country_code (field 1)
        let mut cur = buf;
        let mut matched_code = false;
        while !cur.is_empty() {
            let Some((tag, rest)) = read_varint(cur) else {
                return 0;
            };
            cur = rest;
            let field_num = tag >> 3;
            let wire_type = (tag & 0x07) as u8;
            if field_num == 1 && wire_type == 2 {
                let Some((code_bytes, tail)) = read_len_delimited(cur) else {
                    return 0;
                };
                cur = tail;
                if let Ok(code) = std::str::from_utf8(code_bytes)
                    && codes.iter().any(|w| code.eq_ignore_ascii_case(w))
                {
                    matched_code = true;
                    break;
                }
            } else {
                let Some(tail) = skip_field(cur, wire_type) else {
                    return 0;
                };
                cur = tail;
            }
        }
        if !matched_code {
            return 0;
        }

        // Second pass: extract repeated Domain (field 2)
        let mut cur = buf;
        let mut added = 0usize;
        while !cur.is_empty() {
            let Some((tag, rest)) = read_varint(cur) else {
                break;
            };
            cur = rest;
            let field_num = tag >> 3;
            let wire_type = (tag & 0x07) as u8;
            if field_num == 2 && wire_type == 2 {
                let Some((dom_bytes, tail)) = read_len_delimited(cur) else {
                    break;
                };
                cur = tail;
                if self.parse_domain_msg(dom_bytes) {
                    added += 1;
                }
            } else {
                let Some(tail) = skip_field(cur, wire_type) else {
                    break;
                };
                cur = tail;
            }
        }
        added
    }

    fn parse_domain_msg(&mut self, mut buf: &[u8]) -> bool {
        let mut dtype: u64 = 0;
        let mut val: Option<&str> = None;
        while !buf.is_empty() {
            let Some((tag, rest)) = read_varint(buf) else {
                return false;
            };
            buf = rest;
            let field_num = tag >> 3;
            let wire_type = (tag & 0x07) as u8;
            match (field_num, wire_type) {
                (1, 0) => {
                    let Some((v, tail)) = read_varint(buf) else {
                        return false;
                    };
                    dtype = v;
                    buf = tail;
                }
                (2, 2) => {
                    let Some((vbytes, tail)) = read_len_delimited(buf) else {
                        return false;
                    };
                    val = std::str::from_utf8(vbytes).ok();
                    buf = tail;
                }
                _ => {
                    let Some(tail) = skip_field(buf, wire_type) else {
                        return false;
                    };
                    buf = tail;
                }
            }
        }
        let Some(raw) = val else {
            return false;
        };
        let norm = normalize(raw);
        if norm.is_empty() {
            return false;
        }
        match dtype {
            0 => {
                self.keywords.push(norm.into_boxed_str());
                true
            }
            2 => self.suffixes.insert(norm.into_boxed_str()),
            3 => self.full.insert(norm.into_boxed_str()),
            _ => false, // Skip regex (type=1) for deterministic O(labels) DNS speed
        }
    }

    pub fn is_cn(&self, domain: &str) -> bool {
        let lowered;
        let d = domain.trim_end_matches('.');
        let d = if d.bytes().any(|b| b.is_ascii_uppercase()) {
            lowered = d.to_ascii_lowercase();
            lowered.as_str()
        } else {
            d
        };
        if d.is_empty() {
            return false;
        }
        if self.full.contains(d) || self.suffixes.contains(d) {
            return true;
        }
        let mut rest = d;
        while let Some((_, parent)) = rest.split_once('.') {
            if self.suffixes.contains(parent) {
                return true;
            }
            rest = parent;
        }
        self.keywords.iter().any(|kw| d.contains(kw.as_ref()))
    }
}

fn normalize(raw: &str) -> String {
    raw.trim()
        .trim_start_matches('.')
        .trim_end_matches('.')
        .to_ascii_lowercase()
}

pub(crate) fn read_varint(buf: &[u8]) -> Option<(u64, &[u8])> {
    let mut val = 0u64;
    let mut shift = 0u32;
    for (i, &b) in buf.iter().enumerate() {
        if i >= 10 {
            return None;
        }
        val |= ((b & 0x7F) as u64) << shift;
        if b & 0x80 == 0 {
            return Some((val, &buf[i + 1..]));
        }
        shift += 7;
    }
    None
}

pub(crate) fn read_len_delimited(buf: &[u8]) -> Option<(&[u8], &[u8])> {
    let (len, rest) = read_varint(buf)?;
    let len = usize::try_from(len).ok()?;
    if rest.len() < len {
        return None;
    }
    Some((&rest[..len], &rest[len..]))
}

pub(crate) fn skip_field(buf: &[u8], wire_type: u8) -> Option<&[u8]> {
    match wire_type {
        0 => read_varint(buf).map(|(_, r)| r),
        1 => (buf.len() >= 8).then(|| &buf[8..]),
        2 => read_len_delimited(buf).map(|(_, r)| r),
        5 => (buf.len() >= 4).then(|| &buf[4..]),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pb_varint(mut v: u64, out: &mut Vec<u8>) {
        loop {
            let mut b = (v & 0x7F) as u8;
            v >>= 7;
            if v != 0 {
                b |= 0x80;
            }
            out.push(b);
            if v == 0 {
                break;
            }
        }
    }

    fn pb_bytes(field: u64, payload: &[u8], out: &mut Vec<u8>) {
        pb_varint((field << 3) | 2, out);
        pb_varint(payload.len() as u64, out);
        out.extend_from_slice(payload);
    }

    fn encode_domain(dtype: u64, value: &str) -> Vec<u8> {
        let mut b = Vec::new();
        if dtype != 0 {
            pb_varint(1 << 3, &mut b);
            pb_varint(dtype, &mut b);
        }
        pb_bytes(2, value.as_bytes(), &mut b);
        b
    }

    fn encode_geosite(code: &str, domains: &[(u64, &str)]) -> Vec<u8> {
        let mut entry = Vec::new();
        pb_bytes(1, code.as_bytes(), &mut entry);
        for (dt, val) in domains {
            let d = encode_domain(*dt, val);
            pb_bytes(2, &d, &mut entry);
        }
        let mut list = Vec::new();
        pb_bytes(1, &entry, &mut list);
        list
    }

    #[test]
    fn builtins_match_cn_and_reject_foreign() {
        let m = CnDomainMatcher::with_builtins();
        assert!(m.is_cn("www.gov.cn"));
        assert!(m.is_cn("API.BAIDU.COM."));
        assert!(m.is_cn("upos-sz-mirrorcos.bilivideo.com"));
        assert!(!m.is_cn("www.google.com"));
        assert!(!m.is_cn("api.openai.com"));
    }

    #[test]
    fn geosite_protobuf_parses_suffix_full_and_keyword() {
        let mut raw = encode_geosite(
            "CN",
            &[
                (2, "customcn.org"),
                (3, "exact.only.net"),
                (0, "innercorp"),
            ],
        );
        raw.extend_from_slice(&encode_geosite("US", &[(2, "usa.org")]));

        let mut m = CnDomainMatcher::default();
        let added = m.load_geosite_bytes(&raw, &["CN"]);
        assert_eq!(added, 3);
        assert!(m.is_cn("sub.customcn.org"));
        assert!(m.is_cn("customcn.org"));
        assert!(m.is_cn("exact.only.net"));
        assert!(!m.is_cn("sub.exact.only.net"));
        assert!(m.is_cn("portal.innercorp.io"));
        assert!(!m.is_cn("www.usa.org"));
    }
}
