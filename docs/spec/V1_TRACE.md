# v1 trace

Verification of every rule in docs/spec/RULES.md against v1 (`kshilimanov-design/gtldd-parse`) at
commit `4d0b1c9986904dfbcb94397b105c08e07134db07` (issue #7). Paths are relative to the v1 root; tests
are `tests/<file>.py::<name>`, shortened to `<file>::<name>`. The reasoning lives in the rule wording.

Verdicts:

- **MATCH**: the rule states what v1 code does.
- **CORRECTED**: the draft mis-stated v1 and was fixed to match it.
- **CHANGED**: Tripsheet deliberately differs from v1; the reason is given.
- **NEW**: no v1 code (or v1 specification text only).
- **OPEN**: waits for Kirill (issue #7).

## SRC

| ID | Verdict | v1 code | v1 tests |
| --- | --- | --- | --- |
| SRC-01 | CORRECTED | parser/google_timeline.py:25-95 `stream_segments`; classifier/engine.py:350-354 | test_parser::test_unrecognized_segment_type_yields_warning, ::test_missing_start_time_yields_warning_not_keyerror |
| SRC-02 | CHANGED (range check and per-item skip; v1 aborted the import on a bad value) | parser/google_timeline.py:8-14 `parse_coord` | test_parser::test_parse_coord_basic, ::test_parse_coord_missing_degree_sign |
| SRC-03 | CORRECTED | parser/doordash.py:15-99 `load_events` | test_parser::test_gap_over_24h_skipped, ::test_delivery_before_pickup_skipped, ::test_delivery_equals_pickup_skipped |
| SRC-04 | CHANGED (whole order rows, not single events: v1 lost one of two stacked orders with the same pickup time and store) | classifier/sessions.py:515-607; db.py:466-467 | test_incremental_import::test_stacked_pickups_identical_timestamp_no_silent_event_loss, ::test_reimport_same_file_is_noop |
| SRC-05 | MATCH (DoorDash; Timeline origin is new) | parser/doordash.py:93 `csv_row` | none |
| SRC-06 | NEW | none | none |
| SRC-07 | CHANGED (Timeline by D-25; v1 kept the older import); DoorDash part CORRECTED | classifier/engine.py:104-178 `_resolve_import_boundary`, :356-418; classifier/sessions.py:515-607 | test_incremental_import::test_reimport_superset_csv_adds_only_new_rows, ::test_straddling_segment_kept_and_warned |
| SRC-08 | NEW | none | none |

## SEG

| ID | Verdict | v1 code | v1 tests |
| --- | --- | --- | --- |
| SEG-01 | MATCH (v1 reached it by repair passes) | classifier/continuity_audit.py:127; graph_repair.py:1743, :2122, :2397; final_polish.py:317 | test_alternation_invariant::test_example_a_full_import_no_orphan_leg, test_continuity_audit::test_detects_two_stops_claiming_the_same_time |
| SEG-02 | MATCH | classifier/activity.py:43-65 `_get_waypoints_for_segment`; stops.py:290; activity.py:120 | test_parser::test_fixture_timeline_path_points_parsed |
| SEG-03 | CORRECTED | classifier/graph_repair.py:2122 `fix_zero_gap_stop_pairs`, :1531 `_synthesize_connecting_leg`, :95-200 `refine_transit_window`; config.py:97, :252 | test_post_processing::test_zero_gap_breadcrumb_reconstruction_sets_leg_window_and_trims_both_stops, ::test_zero_gap_restaurant_customer_walking_distance_stays_bare_placeholder, ::test_zero_gap_restaurant_customer_no_coverage_falls_back_to_straight_line |
| SEG-04 | CORRECTED | classifier/gps_cleanup.py:217; graph_repair.py:1131, :2122; config.py:90, :97, :282 | test_post_processing::test_near_zero_distance_merge_two_stops, ::test_merge_same_location_skips_gap_beyond_max_hours, ::test_zero_gap_same_type_restaurant_pair_merges |
| SEG-05 | CORRECTED | classifier/activity.py:68-76 `_is_micro_leg`, :332-346, :528-640; graph_repair.py:278, :587, :746; config.py:91-92 | test_post_processing::test_suppress_short_walk_during_dash, ::test_suppress_same_location_home_walk_no_duration_gate; test_activity::test_restaurant_customer_micro_leg_not_absorbed, ::test_pending_absorbed_distance_flagged_when_no_next_leg_ever_appears |
| SEG-06 | CORRECTED | classifier/gps_cleanup.py:24-215 `detect_lost_movement`; config.py:81-82 | test_post_processing::test_lost_movement_nested_entirely_inside_existing_stop_not_flagged, ::test_lost_movement_gap_already_covered_by_existing_leg_not_double_flagged |
| SEG-07 | CORRECTED (Open resolved with v1 values); CHANGED by issue #228 (D-68: periods at a known place from 5 min, stretched into gaps; runs before SEG-08); CHANGED by issue #244 (D-70: (b) from 15 min instead of v1's 20) | classifier/final_polish.py:383-740; config.py:226, :237 | test_dwell_split::test_find_dwell_run_detects_sparse_real_dwell_despite_424m_gap, ::test_brief_traffic_light_stop_does_not_split_leg |
| SEG-08 | CORRECTED (a landmark on the path, not a dwell) | classifier/location_models.py:99-330 `split_round_trip_landmark_stops` | test_round_trip_landmark::test_round_trip_home_detour_splits_into_two_legs, ::test_round_trip_no_landmark_no_split |
| SEG-09 | CORRECTED (no-mode review added; dashcam and taxi parts NEW) | classifier/activity.py:24-31 `_activity_to_movement_type`, :348-380 (T4.7) | test_classifier::test_unknown_activity_leg_flagged_when_touching_dd_linked_stop, ::test_unknown_activity_leg_not_flagged_without_dd_context |
| SEG-10 | CORRECTED (home yields to an order event within 2 min on stays under 2 h) | classifier/stops.py:343-360 `_process_visit_seg`, :591-619; config.py:98; graph_repair.py:492 | test_classifier::test_delivery_to_home_address_classified_as_delivery, ::test_delivery_to_long_home_stay_keeps_home_type_and_delivery_leg |
| SEG-11 | NEW | none | none |
| SEG-12 | NEW | none | none |
| SEG-13 | NEW (D-35, issue #48: v1 had no dashcam) | none | none |
| SEG-14 | NEW (D-35, issue #47: v1 took positions from visits and interpolation only) | none | none |
| SEG-15 | NEW (issue #121: v1 kept a night at home inside one long Google drive) | none | none |
| SEG-16 | CHANGED (issue #235: v1's zero-gap repair rebuilt the leg window from raw points and trimmed both stops; v2 takes one allowance from the stops where the drive is made, the earlier stop first, raw points and order events as bounds; the dashcam cases are new) | classifier/graph_repair.py:2122 `fix_zero_gap_stop_pairs`, :95-200 `refine_transit_window` | test_post_processing::test_zero_gap_breadcrumb_reconstruction_sets_leg_window_and_trims_both_stops |

## EVT

| ID | Verdict | v1 code | v1 tests |
| --- | --- | --- | --- |
| EVT-01 | MATCH (no combined names, by D-01) | app.py:358-414 | test_post_processing::test_nudge_near_start_extends_from_stop_departure |
| EVT-02 | CORRECTED (v1 code has no 5-min gap review; kept from v1's spec) | classifier/splitter.py:139-293 `split_leg_at_events`; graph_repair.py:1009 | test_splitter::test_split_gps_gap_flags_review, ::test_split_degenerate_waypoints_falls_back_to_time_fraction; test_post_processing::test_orphan_pickup_at_known_store_uses_learned_location |
| EVT-03 | CORRECTED (Open resolved: 60 s) | classifier/graph_repair.py:902-1006; config.py:266 | test_post_processing::test_nudge_near_end_extends_to_stop_arrival, ::test_nudge_skips_event_beyond_threshold |
| EVT-04 | CORRECTED (in hand by CSV pairing; v1 counted first in, first out) | classifier/sessions.py:297-311, :329-420, :423-512 | test_sessions::test_compute_dd_event_id_for_leg_skips_already_claimed_delivery_event; test_db::test_paired_event_id_links_pickup_and_delivery |
| EVT-05 | CORRECTED: merged into CLS-02 | classifier/graph_repair.py:1275-1374 | test_post_processing::test_late_pickup_unknown_becomes_to_pickup, ::test_late_pickup_from_home_with_delivery_leg_not_reclassified |
| EVT-06 | NEW (v1 spec only, CLAUDE.md:997) | none | none |
| EVT-07 | NEW (D-35; extends Stage 5.62 and T6.6 to dashcam runs, without moving boundaries) | classifier/graph_repair.py:902-1006 (the 60 s nudge it extends) | test_post_processing::test_nudge_near_end_extends_to_stop_arrival, ::test_nudge_skips_event_beyond_threshold |

## SES

| ID | Verdict | v1 code | v1 tests |
| --- | --- | --- | --- |
| SES-01 | MATCH | classifier/sessions.py:19-131 `_compute_sessions`; config.py:33 | test_sessions::test_compute_sessions_splits_on_large_gap |
| SES-02 | MATCH | classifier/sessions.py:88-104, :134, :155 | test_sessions::test_home_window_splits_session_even_on_short_gap, ::test_home_window_does_not_split_when_dd_event_fires_during_stop |
| SES-03 | CORRECTED | classifier/sessions.py:233-294 `_get_session_events_for_leg` | test_sessions::test_ambiguous_zone_exact_tie_prefers_upcoming_session |
| SES-04 | NEW | none | none |

## CLS

| ID | Verdict | v1 code | v1 tests |
| --- | --- | --- | --- |
| CLS-01 | CORRECTED | classifier/rules.py:322-346 (Rule 4) | test_classifier::test_classify_commute_to_dash_intermediate_stop_still_commute, ::test_classify_commute_to_dash_large_pregap_is_personal |
| CLS-02 | CORRECTED (absorbs EVT-05) | classifier/rules.py:193-217 (Rule 1) | test_classifier::test_classify_to_pickup, ::test_classify_restaurant_to_restaurant_uses_next_event_pickup |
| CLS-03 | CHANGED (D-26: any origin, home included; v1 gave `unknown` + review from home or labeled places) | classifier/rules.py:219-256 (Rules 2, 2b) | test_classifier::test_classify_rule2b_extends_to_unknown_origin, ::test_classify_gas_station_both_surrounding_legs_deductible |
| CLS-04 | CORRECTED (Rule 3 extended dropped) | classifier/rules.py:258-306 (Rule 3) | test_classifier::test_classify_between_orders, ::test_classify_rule3_requires_empty_stack |
| CLS-05 | CHANGED (D-34, issue #56: every trip of the chain home after the last delivery; v1 classified only the trip that ends at home) | classifier/rules.py:348-358 (Rule 5) | test_classifier::test_classify_commute_from_dash |
| CLS-06 | CHANGED (D-26: with an order in hand the trip is `delivery` by CLS-03) | classifier/rules.py:219-233, :360-367; activity.py:683-708 | test_classifier::test_classify_personal_mid_dash, ::test_delivery_to_long_home_stay_keeps_home_type_and_delivery_leg |
| CLS-07 | CORRECTED (trip duration, not stop) | classifier/rules.py:387-431 (Rule 7); location.py:24; activity.py:676-681 | test_classifier::test_classify_cancelled_order_uses_bounding_circle_radius, ::test_bracket_boundary_14min_both_sides_auto_approved |
| CLS-08 | MATCH | classifier/rules.py:433-452 (Rule 8) | test_classifier::test_classify_personal_by_isolation_no_events |
| CLS-09 | MATCH | classifier/rules.py:453-470 | none |
| CLS-10 | CORRECTED | classifier/graph_repair.py:357-482 | test_post_processing::test_cancelled_order_after_commute_from_dash_reclassified_personal, ::test_resolve_post_dash_unknown_becomes_personal |
| CLS-11 | MATCH | db.py:1283-1318 `get_summary` | test_db::test_get_summary_taxi_counted_separately |
| CLS-12 | NEW | none | none |
| CLS-13 | MATCH (answers keyed to source facts, not rows) | `user_override` guards, e.g. classifier/graph_repair.py:418 | test_post_processing::test_cancelled_order_user_override_unchanged |
| CLS-14 | NEW (issue #23, D-33; v1 had no refuel category: with no order in hand a trip from a gas station fell to Rule 3) | none | none |

## VEN

| ID | Verdict | v1 code | v1 tests |
| --- | --- | --- | --- |
| VEN-01 | CHANGED (D-51: a store name has several places grouped at 300 m; v1's 5 km cap and its review are gone) | classifier/engine.py:444-485; location.py:165, :205-477; config.py:32 | test_location::test_update_store_point_outside_max_radius_growth_withheld, ::test_update_store_multiple_close_honest_visits_reach_true_centroid |
| VEN-02 | MATCH | classifier/location.py:366-381 | test_location::test_update_store_honest_gps_false_does_not_add_observation |
| VEN-03 | CHANGED (D-51: no outlier drop; a center only for a store with one place) | classifier/location.py:596-659, :662-752; config.py:162 | test_location::test_clean_store_obs_outliers_preserves_two_distinct_observations, ::test_correct_interpolated_stop_moves_to_honest_centroid_and_clears_mismatch_flag |
| VEN-04 | CORRECTED (Kirill's v1 decision T6.89) | classifier/location.py:282-306, :356-369; config.py:8, :17 | test_location::test_update_store_locked_mismatch_measured_against_locked_center, ::test_update_store_honest_gps_false_no_mismatch_within_interpolated_tolerance |
| VEN-05 | MATCH | parser/doordash.py; classifier/activity.py:942-963 | test_classifier::test_stacked_pickup_same_store_duplicate_does_not_combine |
| VEN-06 | CHANGED (candidate lists replace plazas, D-01) | classifier/stops.py:682; detour.py:143 | none |
| VEN-07 | MATCH | classifier/location.py:262-306, :1019 | test_location::test_reposition_known_store_sets_center_and_locks |

## CAN

| ID | Verdict | v1 code | v1 tests |
| --- | --- | --- | --- |
| CAN-01 | CORRECTED | classifier/stops.py:463-501 | test_classifier::test_cancelled_order_inference_isolated_store_unchanged; test_post_processing::test_bracketed_inferred_cancelled_stop_cleared_in_stage4 |
| CAN-02 | CORRECTED | classifier/stops.py:487 | none |
| CAN-03 | CORRECTED | classifier/stops.py:476-478, :652, :663 | test_classifier::test_naming_runs_near_work_home_but_flag_fires_when_dd_event_nearby, ::test_visit_at_work_isolated_from_dd_activity_not_flagged |
| CAN-04 | CORRECTED (no "data anomaly" branch in v1 code) | classifier/detour.py:46, :71, :143, :255-389; config.py:38-46 | test_detour::test_analyze_leg_significant_detour_no_store, ::test_analyze_leg_high_ratio_small_absolute_extra_not_flagged |
| CAN-05 | CORRECTED (includes Stage 6.45) | classifier/stops.py:505-530; final_polish.py:742 | test_classifier::test_long_restaurant_stop_with_no_pickup_reclassified_to_unknown, ::test_ambiguous_dwell_resolved_by_home_after |

## DIST

| ID | Verdict | v1 code | v1 tests |
| --- | --- | --- | --- |
| DIST-01 | MATCH (dashcam part NEW) | classifier/activity.py:149; splitter.py:206 | none |
| DIST-02 | CORRECTED | classifier/activity.py:404-460; config.py:129 | test_classifier::test_bad_google_distance_corrected_to_haversine, ::test_bad_google_distance_padding_excluded_regression |
| DIST-03 | CORRECTED | classifier/activity.py:729-770; detour.py:71, :88 | test_haversine_confidence::test_direct_distance_sanity |
| DIST-04 | MATCH | classifier/activity.py:79-113, :787-807; config.py:149, :161 | test_haversine_confidence::test_boundary_both_conditions_exactly_at_threshold_are_confident |
| DIST-05 | CORRECTED | classifier/splitter.py:39-118 | test_splitter::test_split_path_fraction_favors_high_speed_portion |
| DIST-06 | MATCH for lost movement (route, else straight line, review); CHANGED for gap trips (v1 never routed them) | classifier/gps_cleanup.py:160-180; osrm.py; config.py:57 | test_osrm::test_budget_exhausted_skips_network_call |
| DIST-07 | NEW | none | none |
| DIST-08 | CORRECTED (review, not diagnostic) | classifier/activity.py:832-877; config.py:128 | test_min_drive_speed::test_sparse_waypoint_round_trip_flags_low_implied_speed |
| DIST-09 | NEW | none | none |

## LOC

| ID | Verdict | v1 code | v1 tests |
| --- | --- | --- | --- |
| LOC-01 | CORRECTED | classifier/location.py:93-162 `detect_home`; engine.py:549-581; config.py:5 | test_location::test_detect_home_uses_regular_locations_home_label_when_no_visit_or_cluster; test_classifier::test_home_undetermined_emits_warning |
| LOC-02 | CORRECTED (details) | classifier/location_models.py:23-96; config.py:98-99 | test_post_processing::test_detect_regular_locations_excludes_home |
| LOC-03 | CORRECTED | classifier/location_models.py:32-44, :80-88; config.py:106 | test_classifier::test_regular_location_label_available_on_first_reimport_after_wipe |
| LOC-04 | CHANGED (issue #23, D-33: adds `placeId` matching of learned stations, the OSM source, the duration window, "not a gas station" answers; v1 learned circles kept) | classifier/location.py:480-570; final_polish.py (Stage 6.5); config.py:311 | test_post_processing::test_suggest_gas_station_stops_flags_ambiguous_unknown_stop |
| LOC-05 | NEW | none | none |
| LOC-06 | CHANGED (D-27: city and neighborhood; v1 wrote `customer`); "no registry" MATCH | v1 CLAUDE.md:1084-1086; app.py:1626-1640 | none |

## FLX

| ID | Verdict | v1 code | v1 tests |
| --- | --- | --- | --- |
| FLX-01 | NEW | none | none |
| FLX-02 | NEW | none | none |
| FLX-03 | NEW | none | none |

## VEH

Redesigned in docs/design/0001-vehicles-odometer.md; the v1 tables are the starting point, not a target.

| ID | Verdict | v1 code | v1 tests |
| --- | --- | --- | --- |
| VEH-01 | CHANGED (ownership and Part V answers added) | db.py:347 `vehicles` | test_api::test_summary_and_csv_unchanged_when_no_vehicles_defined |
| VEH-02 | CHANGED (local dates, overlap default) | db.py:355 `vehicle_ranges` | test_api::test_vehicle_can_have_multiple_ranges, ::test_overlapping_vehicle_ranges_produce_ambiguous_bucket |
| VEH-03 | CHANGED (answers keyed to time ranges) | db.py:1889 `resolve_leg_vehicle`; `legs.vehicle_id` | test_api::test_summary_splits_miles_across_sequential_vehicles |
| VEH-04 | NEW | none | none |
| VEH-05 | CHANGED (source field) | db.py:380 `odometer_readings` | test_api::test_odometer_import_rejects_unknown_vehicle_atomically |
| VEH-06 | NEW (v1 had no check) | none | none |
| VEH-07 | NEW | none | none |
| VEH-08 | NEW (T8.2 total miles idea) | none | none |
| VEH-09 | CHANGED (per vehicle; v1 summed every vehicle) | db.py:2147 `get_odometer_reconciliation` | test_api::test_odometer_reconciliation_flags_discrepancy_and_respects_excluded |

## REV

| ID | Verdict | v1 code | v1 tests |
| --- | --- | --- | --- |
| REV-01 | MATCH | config.py:37; classifier/activity.py:826-829 | none |
| REV-02 | CORRECTED | classifier/activity.py:268-270, :808-825 | test_activity::test_long_isolated_personal_leg_not_flagged_by_duration_trigger |
| REV-03 | CORRECTED (Open resolved: 2.5) | classifier/detour.py:380-385; config.py:39 | test_detour::test_analyze_leg_moderate_detour_no_store_no_flag |
| REV-04 | MATCH | classifier/rules.py:446-452; activity.py:817-825 | test_activity::test_long_isolated_personal_leg_not_flagged_by_duration_trigger |
| REV-05 | NEW | none | none |
| REV-06 | NEW (v1 spec only, CLAUDE.md:1191; code approves one item at a time) | app.py:1294 | none |

## OUT

| ID | Verdict | v1 code | v1 tests |
| --- | --- | --- | --- |
| OUT-01 | MATCH | db.py:1305-1309, :1922 | test_db::test_get_summary_odometer_includes_null_classification |
| OUT-02 | MATCH (Flex categories NEW) | config.py:326 | test_db::test_get_summary_deductible_classification |
| OUT-03 | CHANGED (odometer denominator, D-24) | db.py:1311 | none |
| OUT-04 | CHANGED (dated rates; v1 used one 2025 rate for every date) | config.py:3 | none |
| OUT-05 | CHANGED (D-27: business trips only, none in review; v1 listed every drive) | app.py:1582-1660 (CSV), :1678 (PDF) | test_api::test_export_csv_includes_needs_review_column_with_correct_per_row_values, ::test_export_pdf_stats_section_includes_needs_review_caveat_when_nonzero |
| OUT-06 | NEW | none | none |
| OUT-07 | MATCH | db.py:1313-1318 | test_db::test_get_summary_taxi_counted_separately |
| OUT-08 | CORRECTED (ISO weeks) | application/summary.py:48; config.py:4 | test_api::test_summary_weekly_buckets_by_local_week_not_raw_utc_week |
| OUT-09 | NEW | none | none |
| OUT-10 | NEW (v1 had per-vehicle totals only) | db.py:1922 `get_summary_by_vehicle` | none |
| OUT-12 | NEW (D-34, issue #24: home office setting) | none | none |
