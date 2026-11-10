ALTER TABLE estate_properties ADD COLUMN category TEXT CHECK(category IN ('residential','new_homes','commercial','farm','stud_farm','development_land'));
ALTER TABLE estate_properties ADD COLUMN is_auction INTEGER NOT NULL DEFAULT 0 CHECK(is_auction IN (0,1) AND (is_auction=0 OR marketing_type='sale'));
