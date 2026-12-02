from controlplane import deployment_sets


def test_shared_runtime_disables_publication_without_changing_member_intent():
    member = {"id": "example", "name": "example", "enabled": True, "state": "READY"}
    unit = {
        "id": "runtime",
        "name": "runtime",
        "enabled": False,
        "members": [member],
    }

    assert not deployment_sets.member_visible(member, unit, {})
    detail = deployment_sets.describe(unit, {})
    assert detail["members"][0]["enabled"]
    assert not detail["members"][0]["lifecycle"]["serving"]
    assert deployment_sets.member_visible(member, unit | {"enabled": True}, {})
