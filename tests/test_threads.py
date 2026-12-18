"""Tests for scope threads and the ``thread`` message filter.

Covers :meth:`Store.thread_summaries` (the thread panel's data for a list, a
sender, or both), :meth:`Store.thread_members` and the ``thread`` filter it
backs on :meth:`Store.query_messages`, :meth:`Store.summary` and
:meth:`Store.message_timeline`, the ``lists`` / ``senders`` counts in the
summary, and the ``GET /api/threads`` endpoint.
"""

from __future__ import annotations

import pytest

from mailing_list_ai_check.config import Config
from mailing_list_ai_check.store import MessageFilters, Store, sha256_text
from mailing_list_ai_check.webapp import create_app

_DAY = "2026-05-{:02d}T10:00:00+00:00"


@pytest.fixture()
def db_path(tmp_path):
    return tmp_path / "scope-threads.db"


@pytest.fixture()
def store(db_path):
    with Store(db_path) as s:
        yield s


def _message(
    store: Store,
    list_id: int,
    key: str,
    day: int | None,
    *,
    address_id: int | None = None,
    in_reply_to: str | None = None,
    label: str | None = None,
    subject: str | None = None,
) -> int:
    message = store.upsert_message(
        message_id=f"<{key}@test>",
        list_id=list_id,
        address_id=address_id,
        subject=subject if subject is not None else f"Subject {key}",
        date=_DAY.format(day) if day is not None else None,
        in_reply_to=in_reply_to,
        raw_body="body",
        uid=None,
    ).message
    if label is not None:
        extraction = store.insert_extraction(
            message_id=message.id, extracted_text=f"text {key}", method="test", status="ok"
        )
        store.insert_score(
            extraction_id=extraction.id,
            text_sha256=sha256_text(f"text {key}"),
            fraction_ai=0.9 if label == "AI" else 0.1,
            label=label,
            detector_version="v3",
        )
    return message.id


@pytest.fixture()
def fixture(store):
    """Two lists with threads that Alice, Bob and Carol take part in.

    ``alpha``: thread A — ``a1`` (Alice, day 1, "Plan"), ``a2`` → a1 (Bob, day 3),
    ``a3`` → a2 (Carol, day 5, messy In-Reply-To); thread B — ``b1`` (Bob, day
    2, "Budget"), ``b2`` → b1 (Bob, day 4); singleton ``c1`` (Carol, day 6).
    ``beta``: thread D — ``d1`` (Carol, day 7), ``d2`` → d1 (Alice, day 8). A
    reply on ``beta`` naming ``a1`` does not join alpha's thread, because
    threads stay within one list. Alice and Alice's second address are linked
    to one person.
    """
    alpha = store.upsert_list("alpha", "Shared Folders/alpha").id
    beta = store.upsert_list("beta", "Shared Folders/beta").id
    alice = store.upsert_address("alice@example.org", "Alice").id
    alice2 = store.upsert_address("alice@work.example", "Alice").id
    bob = store.upsert_address("bob@example.org", "Bob").id
    carol = store.upsert_address("carol@example.org", "Carol").id
    person = store.create_person("Alice")
    store.assign_address_to_person(alice, person.id)
    store.assign_address_to_person(alice2, person.id)

    ids: dict[str, int] = {}
    ids["a1"] = _message(store, alpha, "a1", 1, address_id=alice, label="Human", subject="Plan")
    ids["b1"] = _message(store, alpha, "b1", 2, address_id=bob, label="AI", subject="Budget")
    ids["a2"] = _message(
        store, alpha, "a2", 3, address_id=bob, in_reply_to="<a1@test>", label="Mixed"
    )
    ids["b2"] = _message(store, alpha, "b2", 4, address_id=bob, in_reply_to="<b1@test>")
    ids["a3"] = _message(
        store, alpha, "a3", 5, address_id=carol, in_reply_to=" <a2@test> (comment)"
    )
    ids["c1"] = _message(store, alpha, "c1", 6, address_id=carol)
    ids["d1"] = _message(store, beta, "d1", 7, address_id=carol, subject="Plan for beta")
    ids["d2"] = _message(
        store, beta, "d2", 8, address_id=alice2, in_reply_to="<d1@test>", label="Human"
    )
    ids["x1"] = _message(store, beta, "x1", 9, address_id=bob, in_reply_to="<a1@test>")
    return {"store": store, "ids": ids, "person": person.id}


def _by_subject(result: dict) -> dict[str, dict]:
    return {t["subject"]: t for t in result["threads"]}


# --- Store.thread_summaries -----------------------------------------------------


def test_list_scope_returns_every_thread_newest_first(fixture):
    store, ids = fixture["store"], fixture["ids"]
    result = store.thread_summaries(list_name="alpha")
    assert result["total"] == 3
    assert [t["id"] for t in result["threads"]] == [ids["c1"], ids["a1"], ids["b1"]]
    plan = _by_subject(result)["Plan"]
    assert plan["list"] == "alpha"
    assert plan["count"] == 3
    assert plan["people"] == 3
    assert plan["mine"] == 3
    assert plan["label_counts"] == {"Human": 1, "Mixed": 1}
    assert [p[0] for p in plan["points"]] == [ids["a1"], ids["a2"], ids["a3"]]
    assert [p[4] for p in plan["points"]] == [None, ids["a1"], ids["a2"]]
    assert result["start"] == plan["first"]
    assert result["end"] == _by_subject(result)["Subject c1"]["last"]


def test_sender_scope_spans_lists_and_marks_the_senders_messages(fixture):
    store, ids = fixture["store"], fixture["ids"]
    result = store.thread_summaries(person_id=fixture["person"])
    threads = _by_subject(result)
    assert set(threads) == {"Plan", "Plan for beta"}
    assert threads["Plan"]["mine"] == 1
    assert threads["Plan for beta"]["list"] == "beta"
    assert threads["Plan for beta"]["mine"] == 1
    mine = {p[0]: p[3] for p in threads["Plan"]["points"]}
    assert mine == {ids["a1"]: 1, ids["a2"]: 0, ids["a3"]: 0}


def test_list_and_sender_scope_keeps_the_senders_threads_on_that_list(fixture):
    store, ids = fixture["store"], fixture["ids"]
    result = store.thread_summaries(list_name="alpha", address="BOB@example.org")
    assert [t["id"] for t in result["threads"]] == [ids["a1"], ids["b1"]]
    assert _by_subject(result)["Budget"]["mine"] == 2
    assert _by_subject(result)["Budget"]["people"] == 1


def test_q_filters_on_the_root_subject(fixture):
    store = fixture["store"]
    result = store.thread_summaries(list_name="alpha", q="pla")
    assert [t["subject"] for t in result["threads"]] == ["Plan"]


def test_unknown_scope_yields_no_threads(fixture):
    store = fixture["store"]
    assert store.thread_summaries(list_name="nope")["threads"] == []
    assert store.thread_summaries(address="nobody@example.org")["threads"] == []
    with pytest.raises(ValueError):
        store.thread_summaries()


def test_root_is_the_oldest_message_even_when_a_reply_arrives_first(store):
    lst = store.upsert_list("gamma", "Shared Folders/gamma").id
    reply = _message(store, lst, "r", 5, in_reply_to="<p@test>")
    parent = _message(store, lst, "p", 2)
    undated = _message(store, lst, "u", None, in_reply_to="<r@test>")
    assert store.thread_members(reply) == [parent, reply, undated]
    result = store.thread_summaries(list_name="gamma")
    assert [t["id"] for t in result["threads"]] == [parent]
    assert result["threads"][0]["count"] == 3
    assert len(result["threads"][0]["points"]) == 2


# --- the thread filter ------------------------------------------------------------


def test_thread_filter_selects_the_component(fixture):
    store, ids = fixture["store"], fixture["ids"]
    rows, total = store.query_messages(MessageFilters(thread=ids["a1"]))
    assert total == 3
    assert {r["id"] for r in rows} == {ids["a1"], ids["a2"], ids["a3"]}
    # Any member names the same thread; other filters still combine with AND.
    _, total = store.query_messages(MessageFilters(thread=ids["a3"], address="bob@example.org"))
    assert total == 1
    assert store.summary(MessageFilters(thread=ids["b1"]))["total"] == 2
    assert store.message_timeline(MessageFilters(thread=ids["b1"]))["total"] == 2
    assert store.query_messages(MessageFilters(thread=999_999))[1] == 0


def test_summary_counts_distinct_lists_and_senders(fixture):
    store = fixture["store"]
    whole = store.summary(MessageFilters())
    assert whole["lists"] == 2
    # Alice's two addresses are one person: Alice, Bob, Carol.
    assert whole["senders"] == 3
    assert store.summary(MessageFilters(list_name="beta"))["senders"] == 3


def test_thread_index_cache_tracks_new_messages(fixture, db_path):
    store, ids = fixture["store"], fixture["ids"]
    assert len(store.thread_members(ids["b1"])) == 2
    with Store(db_path) as other:
        alpha = other.get_list_by_name("alpha").id
        _message(other, alpha, "b3", 10, in_reply_to="<b2@test>")
    assert len(store.thread_members(ids["b1"])) == 3


# --- GET /api/threads and the thread param --------------------------------------


@pytest.fixture()
def client(db_path, fixture):
    config = Config(
        imap_host="imap.example.org",
        imap_port=993,
        imap_username="anonymous",
        imap_password="anonymous@example.com",
        pangram_api_key="test-key",
        database_path=str(db_path),
        log_level="INFO",
        flask_host="127.0.0.1",
        flask_port=8050,
    )
    app = create_app(config, frontend_dist=None)
    app.testing = True
    return app.test_client()


def test_api_threads_for_a_list(client, fixture):
    resp = client.get("/api/threads?list=alpha")
    assert resp.status_code == 200
    data = resp.get_json()
    assert data["total"] == 3
    assert data["buckets"][0] == "Human"
    assert data["threads"][1]["id"] == fixture["ids"]["a1"]


def test_api_threads_for_a_sender_and_list(client, fixture):
    data = client.get(f"/api/threads?list=beta&person={fixture['person']}").get_json()
    assert [t["subject"] for t in data["threads"]] == ["Plan for beta"]


@pytest.mark.parametrize(
    "query",
    ["", "?q=x", "?person=1&address=a@example.org", "?list=alpha&person=abc"],
)
def test_api_threads_rejects_bad_scopes(client, query):
    resp = client.get("/api/threads" + query)
    assert resp.status_code == 400
    assert "error" in resp.get_json()


def test_api_messages_and_summary_accept_thread(client, fixture):
    a1 = fixture["ids"]["a1"]
    data = client.get(f"/api/messages?thread={a1}").get_json()
    assert data["total"] == 3
    assert client.get(f"/api/summary?thread={a1}&list=alpha").get_json()["total"] == 3
    assert client.get(f"/api/messages/timeline?thread={a1}").get_json()["total"] == 3
    assert client.get("/api/messages?thread=abc").status_code == 400
