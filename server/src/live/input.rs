//! What the device may ask of a live view, turned into browser commands.

use serde::Deserialize;
use serde_json::{Value, json};

const MAX_TEXT_CHARS: usize = 10_000;
const MAX_PATH_CHARS: usize = 2048;
const MODIFIER_MASK: u8 = 0b1111;
/// Ctrl or Meta: a shortcut, so the key must not also type its letter.
const SHORTCUT_MODIFIERS: u8 = 0b0110;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
pub struct Viewport {
    pub width: u32,
    pub height: u32,
    pub scale: f64,
    #[serde(default)]
    pub mobile: bool,
}

impl Viewport {
    pub fn bounded(self) -> Self {
        let scale = if self.scale.is_finite() { self.scale.clamp(1.0, 3.0) } else { 1.0 };
        Self { width: self.width.clamp(240, 2560), height: self.height.clamp(200, 2560), scale, mobile: self.mobile }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum PointerKind { Move, Down, Up, Wheel }

#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Travel { Back, Forward, Reload }

/// One message from the device. Positions are fractions of the picture, so they stay right
/// however large it is drawn.
#[derive(Debug, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Request {
    Start { path: String, viewport: Viewport },
    Resize { viewport: Viewport },
    Pointer {
        kind: PointerKind,
        x: f64,
        y: f64,
        #[serde(default)]
        dx: f64,
        #[serde(default)]
        dy: f64,
        #[serde(default)]
        right: bool,
        #[serde(default)]
        clicks: u8,
        #[serde(default)]
        modifiers: u8,
    },
    Text { text: String },
    Key { key: String, #[serde(default)] modifiers: u8 },
    Choose { index: u32 },
    Travel { to: Travel },
    Go { path: String },
    Dialog { accept: bool, #[serde(default)] text: String },
    /// The last picture was drawn; the next may come.
    Ack,
}

/// A path on the server the link was opened for. Another server needs its own link.
pub fn page_url(origin: &str, path: &str) -> Option<String> {
    let valid = path.starts_with('/') && !path.starts_with("//") && !path.contains('\\')
        && path.chars().count() <= MAX_PATH_CHARS && !path.chars().any(|c| c.is_control() || c.is_whitespace());
    valid.then(|| format!("{origin}{path}"))
}

pub fn metrics(viewport: Viewport) -> Value {
    json!({ "width": viewport.width, "height": viewport.height, "deviceScaleFactor": viewport.scale, "mobile": viewport.mobile })
}

pub fn screencast(viewport: Viewport) -> Value {
    json!({
        "format": "jpeg", "quality": 72, "everyNthFrame": 1,
        "maxWidth": (f64::from(viewport.width) * viewport.scale).round() as u32,
        "maxHeight": (f64::from(viewport.height) * viewport.scale).round() as u32,
    })
}

fn position(fraction: f64, size: u32) -> f64 {
    let fraction = if fraction.is_finite() { fraction.clamp(0.0, 1.0) } else { 0.0 };
    (fraction * f64::from(size)).min(f64::from(size) - 1.0)
}

fn distance(value: f64) -> f64 {
    if value.is_finite() { value.clamp(-4000.0, 4000.0) } else { 0.0 }
}

pub fn pointer(request: &Request, viewport: Viewport, held: Option<bool>) -> Option<Value> {
    let Request::Pointer { kind, x, y, dx, dy, right, clicks, modifiers } = request else { return None };
    let name = match kind {
        PointerKind::Move => "mouseMoved",
        PointerKind::Down => "mousePressed",
        PointerKind::Up => "mouseReleased",
        PointerKind::Wheel => "mouseWheel",
    };
    let mut event = json!({
        "type": name, "x": position(*x, viewport.width), "y": position(*y, viewport.height), "modifiers": modifiers & MODIFIER_MASK,
    });
    match kind {
        PointerKind::Wheel => {
            event["deltaX"] = json!(distance(*dx));
            event["deltaY"] = json!(distance(*dy));
        }
        PointerKind::Move => {
            // A drag is a move with the button that is still down.
            if let Some(right) = held {
                event["button"] = json!(if right { "right" } else { "left" });
                event["buttons"] = json!(if right { 2 } else { 1 });
            }
        }
        PointerKind::Down | PointerKind::Up => {
            event["button"] = json!(if *right { "right" } else { "left" });
            event["clickCount"] = json!((*clicks).clamp(1, 3));
        }
    }
    Some(event)
}

pub fn text(text: &str) -> Option<Value> {
    if text.is_empty() || text.chars().count() > MAX_TEXT_CHARS {
        return None;
    }
    Some(json!({ "text": text }))
}

/// Windows key code, and the text a key types, for keys with a name.
fn named_key(key: &str) -> Option<(u32, Option<&'static str>)> {
    Some(match key {
        "Backspace" => (8, None),
        "Tab" => (9, None),
        "Enter" => (13, Some("\r")),
        "Escape" => (27, None),
        "PageUp" => (33, None),
        "PageDown" => (34, None),
        "End" => (35, None),
        "Home" => (36, None),
        "ArrowLeft" => (37, None),
        "ArrowUp" => (38, None),
        "ArrowRight" => (39, None),
        "ArrowDown" => (40, None),
        "Delete" => (46, None),
        _ => return None,
    })
}

/// Press and release one key. Unknown names are ignored.
pub fn key(key: &str, modifiers: u8) -> Option<[Value; 2]> {
    let modifiers = modifiers & MODIFIER_MASK;
    let shortcut = modifiers & SHORTCUT_MODIFIERS != 0;
    let (code, typed, physical) = if let Some((code, typed)) = named_key(key) {
        (code, typed.map(String::from), key.to_string())
    } else {
        let mut characters = key.chars();
        let character = characters.next().filter(|c| !c.is_control())?;
        if characters.next().is_some() {
            return None;
        }
        let upper = character.to_ascii_uppercase();
        let physical = match upper {
            'A'..='Z' => format!("Key{upper}"),
            '0'..='9' => format!("Digit{upper}"),
            ' ' => "Space".to_string(),
            _ => String::new(),
        };
        let code = if upper.is_ascii_alphanumeric() || upper == ' ' { upper as u32 } else { 0 };
        (code, Some(character.to_string()), physical)
    };
    let base = json!({ "key": key, "code": physical, "windowsVirtualKeyCode": code, "modifiers": modifiers });
    let mut down = base.clone();
    match typed.filter(|_| !shortcut) {
        Some(typed) => {
            down["type"] = json!("keyDown");
            down["text"] = json!(typed);
        }
        None => down["type"] = json!("rawKeyDown"),
    }
    let mut up = base;
    up["type"] = json!("keyUp");
    Some([down, up])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pages_stay_on_the_server_the_link_was_opened_for() {
        let origin = "http://localhost:3000";
        assert_eq!(page_url(origin, "/a?b=1#c").as_deref(), Some("http://localhost:3000/a?b=1#c"));
        for path in ["", "a", "//evil.example/", "/a b", "/a\nb", "/\\evil", "http://localhost:1/", ".evil.example/", "@evil.example/"] {
            assert_eq!(page_url(origin, path), None, "{path:?}");
        }
        assert_eq!(page_url(origin, &format!("/{}", "a".repeat(3000))), None);
    }

    #[test]
    fn sizes_and_positions_are_bounded() {
        let viewport = Viewport { width: 99_999, height: 1, scale: f64::NAN, mobile: true }.bounded();
        assert_eq!(viewport, Viewport { width: 2560, height: 200, scale: 1.0, mobile: true });
        let request: Request = serde_json::from_value(json!({ "type": "pointer", "kind": "down", "x": 9.0, "y": -1.0, "clicks": 200, "modifiers": 255 })).unwrap();
        let event = pointer(&request, viewport, None).unwrap();
        assert_eq!(event, json!({ "type": "mousePressed", "x": 2559.0, "y": 0.0, "modifiers": 15, "button": "left", "clickCount": 3 }));
    }

    #[test]
    fn a_drag_keeps_its_button_and_a_wheel_has_a_distance() {
        let viewport = Viewport { width: 400, height: 800, scale: 2.0, mobile: true };
        let request: Request = serde_json::from_value(json!({ "type": "pointer", "kind": "move", "x": 0.5, "y": 0.25 })).unwrap();
        assert!(pointer(&request, viewport, None).unwrap().get("button").is_none());
        assert_eq!(pointer(&request, viewport, Some(false)).unwrap()["buttons"], 1);
        let request: Request = serde_json::from_value(json!({ "type": "pointer", "kind": "wheel", "x": 0.5, "y": 0.5, "dy": 1e9 })).unwrap();
        assert_eq!(pointer(&request, viewport, None).unwrap()["deltaY"], 4000.0);
        assert_eq!(screencast(viewport)["maxWidth"], 800);
    }

    #[test]
    fn keys_type_unless_they_are_shortcuts() {
        let [down, up] = key("a", 0).unwrap();
        assert_eq!((down["type"].as_str(), down["text"].as_str(), down["code"].as_str()), (Some("keyDown"), Some("a"), Some("KeyA")));
        assert_eq!(up["type"], "keyUp");
        let [down, _] = key("a", 2).unwrap();
        assert_eq!(down["type"], "rawKeyDown");
        assert!(down.get("text").is_none());
        assert_eq!(key("Enter", 0).unwrap()[0]["text"], "\r");
        for ignored in ["", "F13", "\u{1b}", "ab"] {
            assert!(key(ignored, 0).is_none(), "{ignored:?}");
        }
        assert!(text("").is_none() && text(&"x".repeat(10_001)).is_none());
    }

    #[test]
    fn unknown_requests_are_refused() {
        for message in [json!({ "type": "navigate", "url": "http://x" }), json!({ "type": "pointer", "kind": "drag", "x": 0, "y": 0 }), json!({})] {
            assert!(serde_json::from_value::<Request>(message).is_err());
        }
    }
}
