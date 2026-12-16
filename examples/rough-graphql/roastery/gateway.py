from graphene import ObjectType as Root, Schema
from .desk import counter as menu
from .desk.catalog import Lots as Inventory
from .commands import Weigh as Scale


class TastingDesk(menu.Prices, Inventory, Root):
    def resolve_lot_count(parent, info):
        return 12


class Edits(Root):
    weigh_out = Scale.Field(name="weigh")

    def resolve_weigh_out(parent, info, grams):
        return None


schema = Schema(query=TastingDesk, mutation=Edits)
