-- Optional recommendation metadata only. Existing rows remain NULL.
-- Use scripts/apply-holiday-location-coverage.mjs for an idempotent local apply.
ALTER TABLE holiday ADD COLUMN RegionID INT NULL DEFAULT NULL;
ALTER TABLE holiday ADD COLUMN CityMunicipality VARCHAR(120) NULL DEFAULT NULL;
ALTER TABLE site ADD COLUMN CityMunicipality VARCHAR(120) NULL DEFAULT NULL;
ALTER TABLE holiday ADD CONSTRAINT fk_holiday_coverage_region FOREIGN KEY (RegionID) REFERENCES region (RegionID) ON DELETE SET NULL ON UPDATE CASCADE;
-- No attendance, payroll, or site_special_holiday data is rewritten.
