//! Port of the lead printout in packages/core/src/duty.ts `dutyLines` (used by `kiwi lead`,
//! `kiwi lead standby` and `kiwi lead hand`). Pure: it reads the folded state only.

use crate::state::ChannelState;

/// `dutyLines(state)`: who is lead on duty, the assignment, and the standby leads approved.
pub fn duty_lines(state: &ChannelState) -> Vec<String> {
    let mut standbys: Vec<&str> = state.standbys.keys().map(String::as_str).collect();
    // `[...keys].sort()`: UTF-16 code unit order.
    standbys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    let lead = state.lead.as_deref();
    let home = match (&state.duty, state.home_lead.as_deref()) {
        (Some(_), Some(h)) if !h.is_empty() && Some(h) != lead => {
            format!(" (the channel's own lead: {h})")
        }
        _ => String::new(),
    };
    let assignment = match &state.duty {
        Some(d) => format!("#{}, by {}", d.since, d.by),
        None => "the channel's own lead, no standby on duty".to_string(),
    };
    let standby_text = if standbys.is_empty() {
        "none approved".to_string()
    } else {
        standbys.join(", ")
    };
    vec![
        format!("lead on duty: {}{home}", lead.unwrap_or("nobody")),
        format!("assignment: {assignment}"),
        format!("standby leads: {standby_text}"),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nobody_on_duty_with_no_standby() {
        let lines = duty_lines(&ChannelState::default());
        assert_eq!(
            lines,
            vec![
                "lead on duty: nobody".to_string(),
                "assignment: the channel's own lead, no standby on duty".to_string(),
                "standby leads: none approved".to_string(),
            ]
        );
    }
}
