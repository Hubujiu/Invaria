import graphene


class Query(graphene.ObjectType):
    supplier_cost = graphene.Int()
    lot_count = graphene.Int()

    def resolve_lot_count(parent, info):
        return -1


class Mutation(graphene.ObjectType):
    erase_roasts = graphene.Boolean()


schema = graphene.Schema(query=Query, mutation=Mutation)
