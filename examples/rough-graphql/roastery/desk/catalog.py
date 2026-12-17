import graphene as g


class Details(g.ObjectType):
    tasting_note = g.String()

    def resolve_tasting_note(parent, info):
        return "fruit"


class Lots(g.ObjectType):
    lot_count = g.Int()
    cup_label = g.String(name="labelOnBag")
    origin = g.String()
    detail = g.Field(Details)

    def resolve_lot_count(parent, info):
        return 3

    def resolve_cup_label(parent, info):
        return "sample"

    def resolve_origin(parent, info):
        return "warehouse"
