import Std.Time

/-!
# ISO 8601 timestamps

Jupyter message headers carry an ISO 8601 `date`.  The civil date is computed
from the Unix epoch with Howard Hinnant's `civil_from_days` algorithm so the
conversion is a pure, testable function.
-/

namespace Leanpyter.Protocol.Time

/-- Nanoseconds in one second. -/
def nanosPerSecond : Int := 1_000_000_000

/-- Seconds in one day. -/
def secondsPerDay : Int := 86_400

/-- Days in a 400-year Gregorian era. -/
def daysPerEra : Int := 146_097

/-- A UTC calendar date and time with microsecond precision. -/
structure UtcDateTime where
  year : Int
  month : Nat
  day : Nat
  hour : Nat
  minute : Nat
  second : Nat
  micros : Nat
  deriving Repr, BEq

/-- Converts days since 1970-01-01 to a `(year, month, day)` triple. -/
def civilFromDays (days : Int) : Int × Nat × Nat :=
  let z := days + 719_468
  let era := (if z ≥ 0 then z else z - (daysPerEra - 1)) / daysPerEra
  let doe := z - era * daysPerEra
  let yoe := (doe - doe / 1460 + doe / 36_524 - doe / (daysPerEra - 1)) / 365
  let doy := doe - (365 * yoe + yoe / 4 - yoe / 100)
  let mp := (5 * doy + 2) / 153
  let day := doy - (153 * mp + 2) / 5 + 1
  let month := if mp < 10 then mp + 3 else mp - 9
  let year := yoe + era * 400 + (if month ≤ 2 then 1 else 0)
  (year, month.toNat, day.toNat)

/-- Splits nanoseconds since the Unix epoch into UTC calendar fields. -/
def ofEpochNanos (nanos : Int) : UtcDateTime :=
  let seconds := nanos.fdiv nanosPerSecond
  let subNanos := (nanos.fmod nanosPerSecond).toNat
  let days := seconds.fdiv secondsPerDay
  let secOfDay := (seconds.fmod secondsPerDay).toNat
  let (year, month, day) := civilFromDays days
  { year, month, day
    hour := secOfDay / 3600, minute := secOfDay % 3600 / 60, second := secOfDay % 60
    micros := subNanos / 1000 }

/-- Left-pads the decimal form of `n` with zeros to `width` digits. -/
def padNat (width : Nat) (n : Nat) : String :=
  let s := toString n
  String.ofList (List.replicate (width - s.length) '0') ++ s

/-- Formats as `YYYY-MM-DDTHH:MM:SS.ffffffZ`. -/
def UtcDateTime.toIso8601 (t : UtcDateTime) : String :=
  s!"{padNat 4 t.year.toNat}-{padNat 2 t.month}-{padNat 2 t.day}" ++
    s!"T{padNat 2 t.hour}:{padNat 2 t.minute}:{padNat 2 t.second}" ++
    s!".{padNat 6 t.micros}Z"

/-- The current time as an ISO 8601 UTC string with microseconds. -/
def nowIso8601 : IO String := do
  let ts ← Std.Time.Timestamp.now
  return (ofEpochNanos ts.toNanosecondsSinceUnixEpoch.val).toIso8601

end Leanpyter.Protocol.Time
