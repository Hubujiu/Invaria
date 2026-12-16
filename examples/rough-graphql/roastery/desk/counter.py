from graphene import ObjectType, String, Int, Field
from ..selectors import available as read_stock


class Prices(ObjectType):
    origin = String()
    grams_left = Field(Int, resolver=read_stock)

    def resolve_origin(parent, info):
        return "counter"

    def resolve_grams_left(parent, info):
        return -1
