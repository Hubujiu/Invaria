from django.urls import path
from graphene_django.views import GraphQLView
from roastery import service as retail

urlpatterns = [path("beans/gql/", GraphQLView.as_view(schema=retail))]
