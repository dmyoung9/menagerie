"""Bounded history pages with a stable cursor across operations and requests."""

import json
import math

MAX_SEQ = 9_223_372_036_854_775_807


def decode_cursor(raw):
    if raw is None:
        return None
    cursor = json.loads(raw)
    if not isinstance(cursor, list) or len(cursor) != 3:
        raise ValueError("Invalid cursor")
    ts, source, key = cursor
    if type(ts) not in (int, float) or not math.isfinite(ts):
        raise ValueError("Invalid timestamp")
    if source == "event" and type(key) is int and 0 < key <= MAX_SEQ:
        return ts, source, key
    if source == "request" and isinstance(key, str) and 0 < len(key) <= 128:
        return ts, source, key
    raise ValueError("Invalid cursor")


def page(store, cursor, limit, request_ids=None, event=None, request=None):
    # Both branches seek their own time index, then merge at most 2*(limit+1)
    # records. 'request' sorts after 'event' at equal timestamps.
    def bound(source, key):
        if cursor is None:
            return "", []
        ts, prior_source, prior_key = cursor
        if prior_source == source:
            return f"(ts,{key}) < (?,?)", [ts, prior_key]
        return ("ts <= ?" if source < prior_source else "ts < ?"), [ts]

    def records(connection, source, table, key, scope="", args=()):
        clause, seek = bound(source, key)
        where = " AND ".join(part for part in (scope, clause) if part)
        rows = connection.execute(
            f"SELECT * FROM {table} "
            + (f"WHERE {where} " if where else "")
            + f"ORDER BY ts DESC, {key} DESC LIMIT ?",
            [*args, *seek, limit + 1],
        )
        return [((row["ts"], source, row[key]), row) for row in rows]

    scope = ""
    if request_ids:
        scope = "deployment_id IN (" + ",".join("?" for _ in request_ids) + ")"

    def unpack(row):
        return dict(row) | {"data": json.loads(row["data"])}

    with store.connect() as connection:
        # Use a single read snapshot for both streams.
        connection.execute("BEGIN")
        rows = records(connection, "event", "events", "seq")
        if request_ids != []:
            rows.extend(
                records(
                    connection, "request", "requests", "id", scope, request_ids or ()
                )
            )
        rows.sort(key=lambda row: row[0], reverse=True)
        entries = rows[:limit]
        events = [unpack(row) for (_, source, _), row in entries if source == "event"]
        requests = [
            unpack(row) for (_, source, _), row in entries if source == "request"
        ]
        if cursor is None and event and not any(row["seq"] == event for row in events):
            found = connection.execute(
                "SELECT * FROM events WHERE seq=?", (event,)
            ).fetchone()
            if found:
                events.append(unpack(found))
        if (
            cursor is None
            and request
            and request_ids != []
            and not any(row["id"] == request for row in requests)
        ):
            found = connection.execute(
                "SELECT * FROM requests WHERE id=?"
                + (" AND " + scope if scope else ""),
                [request, *(request_ids or ())],
            ).fetchone()
            if found:
                requests.append(unpack(found))
    return {
        "events": events,
        "requests": requests,
        "through": entries[-1][0][0] if len(rows) > limit else None,
        "next": json.dumps(entries[-1][0], separators=(",", ":"))
        if len(rows) > limit
        else None,
    }
