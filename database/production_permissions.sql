-- SRCA Production Database Permissions
-- Run as the database administrator after initializing the RDS database.
-- Do not run against the local development database.

-- Everything runs in one transaction: all permissions change, or none do.
BEGIN;

-- Three roles, following least privilege:
--   srca_owner    owns the tables (used for migrations), cannot log in itself
--   srca_app      the web app's login: read and write data, nothing more
--   srca_readonly reporting access to the public result views only
-- Create database roles if they do not already exist.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_roles WHERE rolname = 'srca_owner'
    ) THEN
        CREATE ROLE srca_owner NOLOGIN;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_roles WHERE rolname = 'srca_app'
    ) THEN
        CREATE ROLE srca_app LOGIN;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_roles WHERE rolname = 'srca_readonly'
    ) THEN
        CREATE ROLE srca_readonly NOLOGIN;
    END IF;
END
$$;

-- Allow the database administrator to manage objects as srca_owner.
GRANT srca_owner TO CURRENT_USER;

-- Transfer ownership of the application schema.
ALTER SCHEMA srca OWNER TO srca_owner;

-- Transfer existing tables, views and sequences to the maintenance role.
-- Associated indexes and owned sequences follow their tables.
DO $$
DECLARE
    obj RECORD;
BEGIN
    FOR obj IN
        SELECT tablename
        FROM pg_tables
        WHERE schemaname = 'srca'
    LOOP
        EXECUTE format(
            'ALTER TABLE srca.%I OWNER TO srca_owner',
            obj.tablename
        );
    END LOOP;

    FOR obj IN
        SELECT viewname
        FROM pg_views
        WHERE schemaname = 'srca'
    LOOP
        EXECUTE format(
            'ALTER VIEW srca.%I OWNER TO srca_owner',
            obj.viewname
        );
    END LOOP;

    FOR obj IN
        SELECT sequencename
        FROM pg_sequences
        WHERE schemaname = 'srca'
    LOOP
        EXECUTE format(
            'ALTER SEQUENCE srca.%I OWNER TO srca_owner',
            obj.sequencename
        );
    END LOOP;
END
$$;

-- Restrict access to the production database.
REVOKE ALL ON DATABASE srca FROM PUBLIC;

GRANT CONNECT ON DATABASE srca
TO srca_owner, srca_app, srca_readonly;

-- Restrict schema access.
REVOKE ALL ON SCHEMA srca FROM PUBLIC;

GRANT USAGE, CREATE ON SCHEMA srca TO srca_owner;

GRANT USAGE ON SCHEMA srca
TO srca_app, srca_readonly;

-- Allow the application to manage records.
GRANT SELECT, INSERT, UPDATE, DELETE
ON ALL TABLES IN SCHEMA srca
TO srca_app;

-- Allow automatically generated primary keys.
GRANT USAGE, SELECT
ON ALL SEQUENCES IN SCHEMA srca
TO srca_app;

-- Allow read-only access to approved reporting views.
GRANT SELECT ON
    srca.v_public_results,
    srca.v_headline_results,
    srca.v_business_progress
TO srca_readonly;

-- Configure permissions for future objects created by the owner.
ALTER DEFAULT PRIVILEGES FOR ROLE srca_owner
IN SCHEMA srca
GRANT SELECT, INSERT, UPDATE, DELETE
ON TABLES TO srca_app;

ALTER DEFAULT PRIVILEGES FOR ROLE srca_owner
IN SCHEMA srca
GRANT USAGE, SELECT
ON SEQUENCES TO srca_app;

COMMIT;