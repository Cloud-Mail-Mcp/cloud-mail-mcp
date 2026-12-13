//! The unread count on Windows, where the taskbar and the notification area take pictures, not
//! numbers: a red circle with the count for the taskbar button, and the app icon with a red dot
//! for the icon next to the clock.

const RED: [u8; 3] = [220, 38, 38];
const SIZE: usize = 32;

/// 3×5 digits (and "+"), one row per byte.
fn glyph(c: char) -> [u8; 5] {
    match c {
        '0' => [0b111, 0b101, 0b101, 0b101, 0b111],
        '1' => [0b010, 0b110, 0b010, 0b010, 0b111],
        '2' => [0b111, 0b001, 0b111, 0b100, 0b111],
        '3' => [0b111, 0b001, 0b111, 0b001, 0b111],
        '4' => [0b101, 0b101, 0b111, 0b001, 0b001],
        '5' => [0b111, 0b100, 0b111, 0b001, 0b111],
        '6' => [0b111, 0b100, 0b111, 0b101, 0b111],
        '7' => [0b111, 0b001, 0b010, 0b010, 0b010],
        '8' => [0b111, 0b101, 0b111, 0b101, 0b111],
        '9' => [0b111, 0b101, 0b111, 0b001, 0b111],
        _ => [0b000, 0b010, 0b111, 0b010, 0b000], // "+"
    }
}

/// Draw a filled circle with a soft edge over RGBA pixels.
fn circle(px: &mut [u8], width: usize, cx: f32, cy: f32, r: f32) {
    for (i, p) in px.chunks_exact_mut(4).enumerate() {
        let (x, y) = ((i % width) as f32 + 0.5, (i / width) as f32 + 0.5);
        let cover = (r - ((x - cx).powi(2) + (y - cy).powi(2)).sqrt() + 0.5).clamp(0.0, 1.0);
        if cover > 0.0 {
            for (c, red) in p.iter_mut().zip(RED) {
                *c = (*c as f32 * (1.0 - cover) + red as f32 * cover) as u8;
            }
            p[3] = p[3].max((cover * 255.0) as u8);
        }
    }
}

/// A 32×32 red circle with the count ("1".."99", then "99+"), as RGBA.
pub fn count(n: i64) -> (Vec<u8>, u32, u32) {
    let text = if n > 99 {
        "99+".to_string()
    } else {
        n.max(0).to_string()
    };
    let mut px = vec![0u8; SIZE * SIZE * 4];
    let mid = SIZE as f32 / 2.0;
    circle(&mut px, SIZE, mid, mid, mid);
    let scale = match text.len() {
        1 => 4,
        2 => 3,
        _ => 2,
    };
    let gap = scale.min(2);
    let w = text.len() * 3 * scale + (text.len() - 1) * gap;
    let (left, top) = ((SIZE - w) / 2, (SIZE - 5 * scale) / 2);
    for (i, c) in text.chars().enumerate() {
        for (row, bits) in glyph(c).into_iter().enumerate() {
            for col in (0..3).filter(|col| bits & (0b100 >> col) != 0) {
                for dy in 0..scale {
                    for dx in 0..scale {
                        let x = left + i * (3 * scale + gap) + col * scale + dx;
                        let y = top + row * scale + dy;
                        px[(y * SIZE + x) * 4..][..4].copy_from_slice(&[255; 4]);
                    }
                }
            }
        }
    }
    (px, SIZE as u32, SIZE as u32)
}

/// The icon (RGBA) with a red dot in its lower right corner.
pub fn dot(icon: &[u8], width: u32, height: u32) -> Vec<u8> {
    let mut px = icon.to_vec();
    let r = width as f32 * 0.22;
    circle(
        &mut px,
        width as usize,
        width as f32 - r,
        height as f32 - r,
        r,
    );
    px
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_fit_and_differ() {
        let white =
            |(px, _, _): &(Vec<u8>, u32, u32)| px.chunks(4).filter(|p| p[..] == [255; 4]).count();
        for n in [1, 9, 10, 88, 99, 100, 5000] {
            let b = count(n);
            assert_eq!(b.0.len(), 32 * 32 * 4);
            assert!(white(&b) > 20, "{n}");
            assert_eq!(b.0[3], 0, "the corners stay transparent");
        }
        assert_ne!(count(1).0, count(2).0);
        assert_eq!(count(100).0, count(5000).0);
    }

    #[test]
    fn dot_changes_only_the_corner() {
        let icon = vec![10u8; 32 * 32 * 4];
        let px = dot(&icon, 32, 32);
        assert_eq!(px[..16 * 32 * 4], icon[..16 * 32 * 4]);
        let at = (25 * 32 + 25) * 4;
        assert_eq!(px[at..at + 4], [RED[0], RED[1], RED[2], 255]);
    }
}
