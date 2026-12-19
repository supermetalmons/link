CREATE INDEX idx_profile_records_material_total_canonical
ON profile_records_canonical (
  state,
  (COALESCE(dust_sort, 0) + COALESCE(slime_sort, 0) + COALESCE(gum_sort, 0)
   + COALESCE(metal_sort, 0) + COALESCE(ice_sort, 0)) DESC,
  profile_id DESC
)
WHERE state = 'active' AND (
  dust_sort_present = 1 OR slime_sort_present = 1 OR gum_sort_present = 1
  OR metal_sort_present = 1 OR ice_sort_present = 1
);
