//! Routine schedules shared by the server, native clients and the Web shell.
//!
//! The recurrence shape, its accepted bounds and validation live here so every
//! caller rejects the same schedules with the same localized [`ErrorCode`].

use chrono::{DateTime, Datelike, Duration, NaiveTime, TimeZone, Utc};
use chrono_tz::Tz;
use serde::{Deserialize, Serialize};

use crate::i18n::ErrorCode;

/// Smallest accepted `interval` recurrence in minutes.
pub const MIN_INTERVAL_MINUTES: u32 = 1;
/// Largest accepted `interval` recurrence in minutes (one year).
pub const MAX_INTERVAL_MINUTES: u32 = 525_600;

/// Recurrence schedule for a unified routine (owned by `main` or `bot`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "recurrence", rename_all = "snake_case")]
pub enum RoutineSchedule {
    Interval {
        interval_minutes: u32,
    },
    Once {
        run_at: DateTime<Utc>,
    },
    Daily {
        time_of_day: String,
        timezone: String,
    },
    Weekly {
        time_of_day: String,
        /// ISO weekdays 1 (Monday) ..= 7 (Sunday).
        weekdays: Vec<u8>,
        timezone: String,
    },
}

impl RoutineSchedule {
    pub fn next_run(&self, now: DateTime<Utc>) -> Result<DateTime<Utc>, ErrorCode> {
        let (time, zone, weekdays) = match self {
            Self::Interval { interval_minutes } => {
                if !(MIN_INTERVAL_MINUTES..=MAX_INTERVAL_MINUTES).contains(interval_minutes) {
                    return Err(ErrorCode::RoutineIntervalInvalid);
                }
                return Ok(now + Duration::minutes(i64::from(*interval_minutes)));
            }
            Self::Once { run_at } => {
                return (*run_at > now)
                    .then_some(*run_at)
                    .ok_or(ErrorCode::RoutineFutureRequired);
            }
            Self::Daily {
                time_of_day,
                timezone,
            } => (time_of_day, timezone, None),
            Self::Weekly {
                time_of_day,
                weekdays,
                timezone,
            } => {
                if weekdays.is_empty() {
                    return Err(ErrorCode::RoutineWeekdaysRequired);
                }
                if weekdays.iter().any(|&day| !(1..=7).contains(&day)) {
                    return Err(ErrorCode::RoutineWeekdayInvalid);
                }
                (time_of_day, timezone, Some(weekdays))
            }
        };
        let time = time.trim();
        if time.is_empty() {
            return Err(ErrorCode::RoutineTimeRequired);
        }
        let time = NaiveTime::parse_from_str(time, "%H:%M")
            .or_else(|_| NaiveTime::parse_from_str(time, "%H:%M:%S"))
            .map_err(|_| ErrorCode::RoutineTimeInvalid)?;
        let zone = zone
            .trim()
            .parse::<Tz>()
            .map_err(|_| ErrorCode::TimezoneInvalid)?;
        let today = now.with_timezone(&zone).date_naive();
        for days in 0..=14 {
            let date = today + Duration::days(days);
            let weekday = u8::try_from(date.weekday().number_from_monday()).unwrap_or_default();
            if weekdays.is_some_and(|allowed| !allowed.contains(&weekday)) {
                continue;
            }
            let local = date.and_time(time);
            let instant = zone.from_local_datetime(&local).earliest().or_else(|| {
                zone.from_local_datetime(&(local + Duration::hours(1)))
                    .earliest()
            });
            if let Some(next) = instant
                && next > now
            {
                return Ok(next.with_timezone(&Utc));
            }
        }
        Err(ErrorCode::RoutineTimeInvalid)
    }
}

/// How a routine executes relative to its assistant's conversation thread.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(
    feature = "sqlx",
    derive(sqlx::Type),
    sqlx(type_name = "routine_delivery_mode", rename_all = "snake_case")
)]
pub enum RoutineDeliveryMode {
    /// Run alongside chat in a private segment and post the result (default).
    #[default]
    Alongside,
    /// Enter the thread's serialized chat queue.
    InChat,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(year: i32, month: u32, day: u32, hour: u32, minute: u32) -> DateTime<Utc> {
        let Some(instant) = Utc
            .with_ymd_and_hms(year, month, day, hour, minute, 0)
            .single()
        else {
            panic!("invalid test date")
        };
        instant
    }

    #[test]
    fn interval_bounds_are_shared_and_unified() {
        let now = at(2026, 1, 1, 0, 0);
        assert_eq!(
            RoutineSchedule::Interval {
                interval_minutes: MAX_INTERVAL_MINUTES
            }
            .next_run(now),
            Ok(at(2027, 1, 1, 0, 0))
        );
        assert_eq!(
            RoutineSchedule::Interval {
                interval_minutes: MAX_INTERVAL_MINUTES + 1
            }
            .next_run(now),
            Err(ErrorCode::RoutineIntervalInvalid)
        );
        assert_eq!(
            RoutineSchedule::Interval {
                interval_minutes: 0
            }
            .next_run(now),
            Err(ErrorCode::RoutineIntervalInvalid)
        );
    }

    #[test]
    fn validation_reuses_localized_error_codes() {
        let now = at(2026, 1, 1, 0, 0);
        assert_eq!(
            RoutineSchedule::Once {
                run_at: at(2025, 12, 31, 23, 59)
            }
            .next_run(now),
            Err(ErrorCode::RoutineFutureRequired)
        );
        assert_eq!(
            RoutineSchedule::Daily {
                time_of_day: "25:00".to_owned(),
                timezone: "UTC".to_owned(),
            }
            .next_run(now),
            Err(ErrorCode::RoutineTimeInvalid)
        );
        assert_eq!(
            RoutineSchedule::Daily {
                time_of_day: "09:00".to_owned(),
                timezone: "Not/AZone!".to_owned(),
            }
            .next_run(now),
            Err(ErrorCode::TimezoneInvalid)
        );
        assert_eq!(
            RoutineSchedule::Weekly {
                time_of_day: "09:00".to_owned(),
                weekdays: Vec::new(),
                timezone: "Europe/Paris".to_owned(),
            }
            .next_run(now),
            Err(ErrorCode::RoutineWeekdaysRequired)
        );
        assert_eq!(
            RoutineSchedule::Weekly {
                time_of_day: "09:00".to_owned(),
                weekdays: vec![1, 8],
                timezone: "Europe/Paris".to_owned(),
            }
            .next_run(now),
            Err(ErrorCode::RoutineWeekdayInvalid)
        );
        assert!(
            RoutineSchedule::Daily {
                time_of_day: "09:30".to_owned(),
                timezone: "America/New_York".to_owned(),
            }
            .next_run(now)
            .is_ok()
        );
    }
}
