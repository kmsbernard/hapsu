"""hapsu-cleanup container jobs.

Shared pieces (config, catalog connection, commit retries, JSON reporting) live in their
own modules so that every job (TTL now, the GDPR batch delete in C2) uses the same ones.
"""
