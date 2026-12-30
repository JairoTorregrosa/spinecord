// What a robot's drivetrain physically is (a robot file's `twin.drive`, CONTRACT §3), for any simulated device that
// rolls in a world. Pure data.
/**
 * The friction coefficient of a tread on a classroom floor, by kind (a robot file's `twin.drive.tread`): LEGO rubber
 * tyres measured 1.0-1.2 on wood, plastic EV3 track links about 0.25 (CONTRACT §4 Twin cites both); the low end of
 * the tyres' range. With the robot's weight it decides whether a wheel against a wall slips or stalls: an EV3 of 1 kg
 * on 5.6 cm wheels grips with 9.8 N (tyres) or 2.5 N (tracks) against the 29 N its two large motors push, so both
 * slip. Not measured on a robot.
 */
export const TREAD_GRIP = { tyres: 1.0, tracks: 0.25 } as const;
export type Tread = keyof typeof TREAD_GRIP;

/** What a twin's build says the drivetrain physically is (a robot file's `twin.drive`); each absent field is the profile's. */
export interface PhysicalDrive {
  wheel_diameter_cm?: number;
  axle_track_cm?: number;
  turn_scrub?: number;
  /** What the robot weighs (g) and how its tread grips the floor (friction coefficient): both or neither. */
  mass_g?: number;
  grip?: number;
}
