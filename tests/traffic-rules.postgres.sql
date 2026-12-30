\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
  v_table text;
  v_can_insert boolean;
  v_can_update boolean;
  v_can_delete boolean;
  v_can_select boolean;
  v_rpc_count integer;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['traffic_rules', 'rule_sources', 'penalty_ranges', 'rule_versions'] LOOP
    SELECT has_table_privilege('service_role', format('public.%I', v_table), 'INSERT'),
           has_table_privilege('service_role', format('public.%I', v_table), 'UPDATE'),
           has_table_privilege('service_role', format('public.%I', v_table), 'DELETE'),
           has_table_privilege('service_role', format('public.%I', v_table), 'SELECT')
      INTO v_can_insert, v_can_update, v_can_delete, v_can_select;
    IF v_can_insert OR v_can_update OR v_can_delete OR NOT v_can_select THEN
      RAISE EXCEPTION '[FAIL] unexpected service_role privileges on public.% (I:%, U:%, D:%, S:%)',
        v_table, v_can_insert, v_can_update, v_can_delete, v_can_select;
    END IF;
    RAISE NOTICE '[PASS] service_role has SELECT only on public.%', v_table;
  END LOOP;

  SELECT count(*) INTO v_rpc_count
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname = 'import_traffic_rule';
  IF v_rpc_count <> 1 THEN
    RAISE EXCEPTION '[FAIL] expected one import_traffic_rule signature, found %', v_rpc_count;
  END IF;
  IF NOT has_function_privilege(
    'service_role',
    'public.import_traffic_rule(jsonb,jsonb,jsonb,text,text,boolean,boolean)',
    'EXECUTE'
  ) THEN
    RAISE EXCEPTION '[FAIL] service_role cannot execute the import RPC';
  END IF;
  IF has_function_privilege(
    'anon',
    'public.import_traffic_rule(jsonb,jsonb,jsonb,text,text,boolean,boolean)',
    'EXECUTE'
  ) OR has_function_privilege(
    'authenticated',
    'public.import_traffic_rule(jsonb,jsonb,jsonb,text,text,boolean,boolean)',
    'EXECUTE'
  ) THEN
    RAISE EXCEPTION '[FAIL] public-facing roles can execute the import RPC';
  END IF;
  RAISE NOTICE '[PASS] one RPC signature with restricted EXECUTE privilege';
END
$$;

CREATE FUNCTION pg_temp.test_traffic_rule_import(
  p_violation_type text,
  p_rule_status text,
  p_effective_date date,
  p_penalties jsonb,
  p_snapshot_mode text,
  p_confirm_full_snapshot boolean,
  p_allow_verified_downgrade boolean,
  p_change_reason text
)
RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM public.import_traffic_rule(
    jsonb_build_object(
      'violation_type', p_violation_type,
      'violation_name', 'Integration test rule',
      'law_name', 'TEST ONLY',
      'article_number', 'TEST ONLY',
      'official_source_url', 'https://example.gov.tw/integration-test',
      'source_authority', 'TEST ONLY',
      'effective_date', p_effective_date,
      'last_verified_at', now(),
      'verification_status', p_rule_status
    ),
    p_penalties,
    jsonb_build_object(
      'source_name', 'TEST ONLY',
      'authority', 'TEST ONLY',
      'source_url', 'https://example.gov.tw/integration-test',
      'source_type', 'official',
      'last_checked_at', now(),
      'verification_status', 'verified'
    ),
    p_change_reason,
    p_snapshot_mode,
    p_confirm_full_snapshot,
    p_allow_verified_downgrade
  );
END
$$;

SET LOCAL ROLE service_role;

DO $$
DECLARE
  v_error text;
  v_future_date date := current_date + 1;
BEGIN
  BEGIN
    INSERT INTO public.traffic_rules (violation_type, violation_name, verification_status)
    VALUES ('__test_bypass__', 'TEST ONLY', 'unverified');
  EXCEPTION WHEN insufficient_privilege THEN
    v_error := SQLERRM;
  END;
  IF v_error IS NULL THEN
    RAISE EXCEPTION '[FAIL] service_role can directly INSERT traffic_rules';
  END IF;
  RAISE NOTICE '[PASS] direct INSERT is denied';

  v_error := NULL;
  BEGIN
    PERFORM public.import_traffic_rule(
      jsonb_build_object(
        'violation_type', 'parking',
        'violation_name', 'TEST ONLY',
        'effective_date', v_future_date,
        'verification_status', 'unverified'
      ),
      '[]'::jsonb,
      '{}'::jsonb,
      'future effective date integration test',
      'partial',
      false,
      false
    );
  EXCEPTION WHEN raise_exception THEN
    v_error := SQLERRM;
  END;
  IF v_error IS DISTINCT FROM
    '目前 schema 為單一現行規則結構，不支援預先匯入未來生效版本' THEN
    RAISE EXCEPTION '[FAIL] future-date rejection mismatch; got %', v_error;
  END IF;
  RAISE NOTICE '[PASS] future effective date is rejected';
END
$$;

DO $$
DECLARE
  v_today date := current_date;
  v_car_penalty jsonb;
  v_motorcycle_penalty jsonb;
  v_error text;
  v_motorcycle_status text;
  v_motorcycle_count integer;
  v_car_min integer;
  v_rule_status text;
BEGIN
  v_car_penalty := jsonb_build_object(
    'vehicle_type', 'car',
    'applicable_condition', 'red-light-general',
    'fine_min', 1800,
    'fine_max', 5400,
    'official_source_url', 'https://example.gov.tw/integration-test',
    'effective_date', v_today,
    'last_verified_at', now(),
    'verification_status', 'verified'
  );
  v_motorcycle_penalty := jsonb_build_object(
    'vehicle_type', 'motorcycle',
    'applicable_condition', 'red-light-general',
    'fine_min', 1800,
    'fine_max', 3600,
    'official_source_url', 'https://example.gov.tw/integration-test',
    'effective_date', v_today,
    'last_verified_at', now(),
    'verification_status', 'verified'
  );

  PERFORM pg_temp.test_traffic_rule_import(
    'red-light', 'verified', v_today,
    jsonb_build_array(v_car_penalty, v_motorcycle_penalty),
    'full', true, false, 'integration baseline'
  );
  RAISE NOTICE '[PASS] baseline verified rule and two penalty ranges imported';

  v_car_penalty := jsonb_set(v_car_penalty, '{fine_min}', '2000'::jsonb);
  PERFORM pg_temp.test_traffic_rule_import(
    'red-light', 'verified', v_today,
    jsonb_build_array(v_car_penalty),
    'partial', false, false, 'partial snapshot integration test'
  );
  SELECT pr.verification_status INTO v_motorcycle_status
  FROM public.penalty_ranges pr
  JOIN public.traffic_rules tr ON tr.id = pr.rule_id
  WHERE tr.violation_type = 'red-light' AND pr.vehicle_type = 'motorcycle';
  IF v_motorcycle_status IS DISTINCT FROM 'verified' THEN
    RAISE EXCEPTION '[FAIL] partial mode changed omitted motorcycle status to %', v_motorcycle_status;
  END IF;
  RAISE NOTICE '[PASS] partial mode preserves omitted motorcycle range';

  v_error := NULL;
  BEGIN
    PERFORM pg_temp.test_traffic_rule_import(
      'red-light', 'verified', v_today,
      jsonb_build_array(v_car_penalty),
      'full', false, false, 'missing full confirmation test'
    );
  EXCEPTION WHEN raise_exception THEN
    v_error := SQLERRM;
  END;
  IF v_error IS DISTINCT FROM
    'full snapshot requires confirm_full_snapshot for an empty penalties array or an existing verified rule' THEN
    RAISE EXCEPTION '[FAIL] full snapshot confirmation guard mismatch; got %', v_error;
  END IF;
  RAISE NOTICE '[PASS] full snapshot of existing verified rule requires confirmation';

  v_error := NULL;
  BEGIN
    PERFORM pg_temp.test_traffic_rule_import(
      'parking', 'unverified', v_today, '[]'::jsonb,
      'full', false, false, 'empty full snapshot test'
    );
  EXCEPTION WHEN raise_exception THEN
    v_error := SQLERRM;
  END;
  IF v_error IS DISTINCT FROM
    'full snapshot requires confirm_full_snapshot for an empty penalties array or an existing verified rule' THEN
    RAISE EXCEPTION '[FAIL] empty full snapshot guard mismatch; got %', v_error;
  END IF;
  RAISE NOTICE '[PASS] empty full snapshot requires confirmation';

  PERFORM pg_temp.test_traffic_rule_import(
    'red-light', 'verified', v_today,
    jsonb_build_array(v_car_penalty),
    'full', true, false, 'confirmed full snapshot integration test'
  );
  SELECT count(*), max(pr.verification_status)
    INTO v_motorcycle_count, v_motorcycle_status
  FROM public.penalty_ranges pr
  JOIN public.traffic_rules tr ON tr.id = pr.rule_id
  WHERE tr.violation_type = 'red-light' AND pr.vehicle_type = 'motorcycle';
  IF v_motorcycle_count <> 1 OR v_motorcycle_status <> 'expired' THEN
    RAISE EXCEPTION '[FAIL] full mode did not expire and preserve omitted range (count %, status %)',
      v_motorcycle_count, v_motorcycle_status;
  END IF;
  RAISE NOTICE '[PASS] confirmed full mode expires omitted range without deleting it';

  v_error := NULL;
  BEGIN
    PERFORM pg_temp.test_traffic_rule_import(
      'red-light', 'unverified', v_today, '[]'::jsonb,
      'partial', false, false, 'unauthorized downgrade test'
    );
  EXCEPTION WHEN raise_exception THEN
    v_error := SQLERRM;
  END;
  IF v_error IS DISTINCT FROM
    'downgrading an existing verified rule requires allow_verified_downgrade' THEN
    RAISE EXCEPTION '[FAIL] unauthorized verified-rule downgrade was not blocked; got %', v_error;
  END IF;
  RAISE NOTICE '[PASS] verified rule downgrade is blocked without explicit authorization';

  v_error := NULL;
  BEGIN
    PERFORM pg_temp.test_traffic_rule_import(
      'red-light', 'unverified', v_today, '[]'::jsonb,
      'partial', false, true, 'authorized downgrade integration test'
    );
  EXCEPTION WHEN OTHERS THEN
    v_error := SQLERRM;
  END;
  IF v_error IS NOT NULL THEN
    RAISE EXCEPTION '[FAIL] explicitly authorized downgrade failed: %', v_error;
  END IF;
  SELECT verification_status INTO v_rule_status
  FROM public.traffic_rules WHERE violation_type = 'red-light';
  IF v_rule_status IS DISTINCT FROM 'unverified' THEN
    RAISE EXCEPTION '[FAIL] authorized downgrade did not set unverified status';
  END IF;
  RAISE NOTICE '[PASS] explicitly authorized downgrade is permitted';

  v_error := NULL;
  BEGIN
    PERFORM pg_temp.test_traffic_rule_import(
      'red-light', 'unverified', v_today,
      jsonb_build_array(
        jsonb_set(v_car_penalty, '{fine_min}', '4000'::jsonb),
        jsonb_build_object(
          'vehicle_type', 'truck',
          'applicable_condition', 'red-light-general',
          'fine_min', null,
          'fine_max', null,
          'official_source_url', 'https://example.gov.tw/integration-test',
          'effective_date', v_today,
          'verification_status', 'invalid_status_to_trigger_rollback'
        )
      ),
      'partial', false, false, 'rollback integration test'
    );
  EXCEPTION WHEN raise_exception THEN
    v_error := SQLERRM;
  END;
  IF v_error IS DISTINCT FROM 'invalid penalty verification_status' THEN
    RAISE EXCEPTION '[FAIL] expected invalid penalty status failure; got %', v_error;
  END IF;
  SELECT fine_min INTO v_car_min
  FROM public.penalty_ranges pr
  JOIN public.traffic_rules tr ON tr.id = pr.rule_id
  WHERE tr.violation_type = 'red-light' AND pr.vehicle_type = 'car';
  IF v_car_min <> 2000 THEN
    RAISE EXCEPTION '[FAIL] failed import did not rollback earlier penalty update; got %', v_car_min;
  END IF;
  RAISE NOTICE '[PASS] failed import rolls back earlier penalty update';
END
$$;

RESET ROLE;
ROLLBACK;
