-- Remembers explicit unchecked location matches for a particular attendance date.
-- Existing saved mappings and payroll/attendance remain unchanged.
CREATE TABLE IF NOT EXISTS site_special_holiday_opt_out (
  SiteID INT NOT NULL,
  HolidayID INT NOT NULL,
  AttendanceDate DATE NOT NULL,
  UpdatedBy INT NULL,
  CreatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UpdatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (SiteID, HolidayID, AttendanceDate),
  KEY idx_special_holiday_opt_out_date (SiteID, AttendanceDate),
  CONSTRAINT fk_special_holiday_opt_out_site FOREIGN KEY (SiteID) REFERENCES site (SiteID) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_special_holiday_opt_out_holiday FOREIGN KEY (HolidayID) REFERENCES holiday (HolidayID) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
